import prisma from '../lib/prisma';
import LeadPost from '../models/lead-post.model';

export function extractLinkedInActivityId(str?: string | null): string | null {
    if (!str) return null;
    const match = str.match(/(?:activity|share)[:\-](\d+)/i) || str.match(/urn:li:(?:activity|share):(\d+)/i) || str.match(/^(\d{18,20})$/);
    if (match) return match[1];
    return null;
}

export function extractTwitterTweetId(str?: string | null): string | null {
    if (!str) return null;
    const match = str.match(/status\/(\d+)/i) || str.match(/^(\d{15,22})$/);
    if (match) return match[1];
    return null;
}

export function extractRedditPostId(str?: string | null): string | null {
    if (!str) return null;
    const match = str.match(/\/comments\/([a-zA-Z0-9]+)/i) || str.match(/^([a-zA-Z0-9]{5,10})$/);
    if (match) return match[1];
    return null;
}

export function extractProfileSlug(url?: string | null): string | null {
    if (!url) return null;
    const clean = url.trim().replace(/[?#].*$/, '').replace(/\/+$/, '');
    const liMatch = clean.match(/linkedin\.com\/(?:in|company)\/([a-zA-Z0-9_\-%]+)/i);
    if (liMatch) return liMatch[1].toLowerCase();
    const twMatch = clean.match(/(?:twitter|x)\.com\/([a-zA-Z0-9_]+)/i);
    if (twMatch && !['home', 'explore', 'search', 'notifications', 'messages', 'i'].includes(twMatch[1].toLowerCase())) {
        return twMatch[1].toLowerCase();
    }
    const rdMatch = clean.match(/reddit\.com\/user\/([a-zA-Z0-9_\-]+)/i);
    if (rdMatch) return rdMatch[1].toLowerCase();
    return null;
}

export function getLeadDedupKey(lead: {
    platform: string;
    post_id: string;
    url: string;
    content: string;
}): string {
    const activityId = extractLinkedInActivityId(lead.url) || extractLinkedInActivityId(lead.post_id);
    if (activityId) {
        return `${lead.platform}:activity:${activityId}`;
    }

    const tweetId = extractTwitterTweetId(lead.url) || extractTwitterTweetId(lead.post_id);
    if (tweetId) {
        return `${lead.platform}:tweet:${tweetId}`;
    }

    const redditId = extractRedditPostId(lead.url) || extractRedditPostId(lead.post_id);
    if (redditId) {
        return `${lead.platform}:reddit:${redditId}`;
    }

    const url = lead.url?.trim();
    if (url && url !== '#' && !url.startsWith('manual://')) {
        return `${lead.platform}:url:${url.toLowerCase()}`;
    }

    const content = lead.content?.trim();
    if (content && content.length >= 40) {
        return `${lead.platform}:content:${content.slice(0, 100)}`;
    }

    return `${lead.platform}:post_id:${lead.post_id}`;
}

export async function findExistingLeadPost(options: {
    post_id?: string;
    platform?: string;
    crossPlatform?: boolean;
    url?: string | null;
    authorUrl?: string | null;
    authorName?: string | null;
    content?: string | null;
    email?: string | null;
    phone?: string | null;
}) {
    const { post_id, platform, crossPlatform, url, authorUrl, authorName, content, email, phone } = options;
    const base: Record<string, any> = { is_deleted: false };
    if (platform && !crossPlatform && platform !== 'manual') {
        base.platform = platform;
    }

    // 1. Exact post_id match
    if (post_id) {
        const byId = await LeadPost.findOne({ ...base, post_id });
        if (byId) return byId;
    }

    // 2. Direct Email Match (checks top-level email, content, and contact_info JSON)
    if (email && email.trim()) {
        const normalizedEmail = email.trim().toLowerCase();
        const byEmail = await prisma.leadPost.findFirst({
            where: {
                is_deleted: false,
                OR: [
                    { email: normalizedEmail },
                    { content: { contains: normalizedEmail, mode: 'insensitive' } },
                    { contact_info: { path: ['email'], equals: normalizedEmail } },
                ],
            },
        });
        if (byEmail) return byEmail;
    }

    // 3. Direct Phone Match (checks content and contact_info JSON)
    if (phone && phone.trim()) {
        const digitsOnly = phone.replace(/\D/g, '');
        const cleanPhone = digitsOnly.length >= 10 ? digitsOnly.slice(-10) : phone.trim();
        if (cleanPhone.length >= 7) {
            const byPhone = await prisma.leadPost.findFirst({
                where: {
                    is_deleted: false,
                    OR: [
                        { content: { contains: cleanPhone } },
                        { contact_info: { path: ['phone'], string_contains: cleanPhone } },
                    ],
                },
            });
            if (byPhone) return byPhone;
        }
    }

    // 4. Author Profile & Name Match (Lifetime memory across past months)
    const effectiveAuthorUrl = authorUrl || (url && !url.startsWith('manual://') && (url.includes('/in/') || url.includes('/user/') || url.includes('twitter.com/')) ? url : null);
    const profileSlug = extractProfileSlug(effectiveAuthorUrl);
    if (profileSlug && profileSlug.length >= 3) {
        const byAuthor = await prisma.leadPost.findFirst({
            where: {
                is_deleted: false,
                OR: [
                    { url: { contains: profileSlug, mode: 'insensitive' } },
                    { author: { path: ['url'], string_contains: profileSlug } },
                    { contact_info: { path: ['linkedin_public_id'], equals: profileSlug } },
                ],
            },
        });
        if (byAuthor) return byAuthor;
    }

    if (authorName && authorName.trim() && !['manual entry', 'unknown', 'prospect', 'reddit user'].includes(authorName.trim().toLowerCase())) {
        const cleanName = authorName.trim();
        const byAuthorName = await prisma.leadPost.findFirst({
            where: {
                is_deleted: false,
                author: { path: ['name'], equals: cleanName },
            },
        });
        if (byAuthorName && content && byAuthorName.content) {
            const normA = content.replace(/[^\w\s]/g, '').replace(/\s+/g, ' ').slice(0, 45).toLowerCase().trim();
            const normB = byAuthorName.content.replace(/[^\w\s]/g, '').replace(/\s+/g, ' ').toLowerCase();
            if (normA.length >= 20 && normB.includes(normA)) return byAuthorName;
        }
    }

    // 5. Platform-specific universal identifier matching (Cross-Tool Deduplication)
    // Ensures if Tool A (e.g. Apify) scraped Post A, Tool B (e.g. Scrapingdog/Crawlbase) cannot duplicate it
    if (platform === 'linkedin') {
        const activityId = extractLinkedInActivityId(url) || extractLinkedInActivityId(post_id);
        if (activityId) {
            const byActivity = await prisma.leadPost.findFirst({
                where: {
                    ...base,
                    OR: [
                        { url: { contains: activityId } },
                        { post_id: { contains: activityId } },
                    ],
                },
            });
            if (byActivity) return byActivity;
        }
    } else if (platform === 'twitter') {
        const tweetId = extractTwitterTweetId(url) || extractTwitterTweetId(post_id);
        if (tweetId) {
            const byTweet = await prisma.leadPost.findFirst({
                where: {
                    ...base,
                    OR: [
                        { url: { contains: tweetId } },
                        { post_id: tweetId },
                    ],
                },
            });
            if (byTweet) return byTweet;
        }
    } else if (platform === 'reddit') {
        const redditId = extractRedditPostId(url) || extractRedditPostId(post_id);
        if (redditId) {
            const byReddit = await prisma.leadPost.findFirst({
                where: {
                    ...base,
                    OR: [
                        { url: { contains: redditId } },
                        { post_id: redditId },
                    ],
                },
            });
            if (byReddit) return byReddit;
        }
    } else if (platform === 'github' || platform === 'youtube') {
        const byPlatformId = await prisma.leadPost.findFirst({
            where: {
                ...base,
                OR: [
                    { post_id },
                    { url: { contains: post_id } },
                ],
            },
        });
        if (byPlatformId) return byPlatformId;
    }

    // 6. Normalized Post URL Matching
    const normalizedUrl = url?.trim();
    if (normalizedUrl && normalizedUrl !== '#' && !normalizedUrl.startsWith('manual://')) {
        const cleanUrl = normalizedUrl.split('?')[0].toLowerCase();
        const byUrl = await prisma.leadPost.findFirst({
            where: {
                ...base,
                OR: [
                    { url: normalizedUrl },
                    { url: { startsWith: cleanUrl, mode: 'insensitive' } },
                ],
            },
        });
        if (byUrl) return byUrl;
    }

    // 7. Content Fingerprinting & Whitespace Normalization
    const trimmedContent = content?.trim();
    if (trimmedContent && trimmedContent.length >= 35) {
        // Strip URLs, punctuation, and multiple spaces to match reposts with slightly altered intro/links
        const normalizedContent = trimmedContent
            .replace(/https?:\/\/\S+/gi, '')
            .replace(/[^\w\s]/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();

        const cleanPrefix = normalizedContent.slice(0, 75);
        if (cleanPrefix.length >= 30) {
            const byPrefix = await prisma.leadPost.findFirst({
                where: {
                    ...base,
                    content: { contains: cleanPrefix, mode: 'insensitive' },
                },
            });
            if (byPrefix) return byPrefix;
        }

        const byExact = await prisma.leadPost.findFirst({
            where: { ...base, content: trimmedContent },
        });
        if (byExact) return byExact;
    }

    return null;
}

export function isDuplicateKeyError(error: unknown): boolean {
    return (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        (error as { code: string }).code === 'P2002'
    );
}

function scoreLeadForKeep(lead: {
    id: string;
    claimed_count: number;
    enrichment_status: string | null;
    email: string | null;
    intelligence: string | null;
    created_at: Date;
}) {
    let score = 0;
    if (lead.claimed_count > 0) score += 100;
    if (lead.email) score += 50;
    if (lead.intelligence) score += 30;
    if (lead.enrichment_status === 'found') score += 20;
    return score;
}

export async function removeDuplicateLeads(): Promise<{
    groups: number;
    removed: number;
    kept: number;
}> {
    const leads = await prisma.leadPost.findMany({
        where: { is_deleted: false },
        select: {
            id: true,
            post_id: true,
            platform: true,
            url: true,
            content: true,
            claimed_count: true,
            enrichment_status: true,
            email: true,
            intelligence: true,
            created_at: true,
        },
        orderBy: { created_at: 'asc' },
    });

    const groups = new Map<string, typeof leads>();
    for (const lead of leads) {
        const key = getLeadDedupKey(lead);
        const bucket = groups.get(key) || [];
        bucket.push(lead);
        groups.set(key, bucket);
    }

    const toRemove: string[] = [];
    let duplicateGroups = 0;

    for (const [, bucket] of groups) {
        if (bucket.length <= 1) continue;
        duplicateGroups++;

        const sorted = [...bucket].sort((a, b) => {
            const scoreDiff = scoreLeadForKeep(b) - scoreLeadForKeep(a);
            if (scoreDiff !== 0) return scoreDiff;
            return a.created_at.getTime() - b.created_at.getTime();
        });

        const [, ...dupes] = sorted;
        toRemove.push(...dupes.map((l) => l.id));
    }

    if (toRemove.length > 0) {
        await prisma.leadPost.updateMany({
            where: { id: { in: toRemove } },
            data: { is_deleted: true, deleted_at: new Date() },
        });
    }

    return {
        groups: duplicateGroups,
        removed: toRemove.length,
        kept: leads.length - toRemove.length,
    };
}

/**
 * Post-save (2nd checkpoint) deduplication: catches same-millisecond race conditions
 * and cross-platform duplicates right after insert. Soft-deletes the newly saved row
 * if an older non-deleted lead with the same normalized content already exists.
 */
export async function dedupLeadPostAfterSave(
    savedId: string,
    content?: string | null
): Promise<boolean> {
    const snippet = (content || '').trim().replace(/\s+/g, ' ').slice(0, 80);
    if (snippet.length < 40) return false;

    const older = await prisma.leadPost.findFirst({
        where: {
            id: { not: savedId },
            is_deleted: false,
            content: { contains: snippet, mode: 'insensitive' },
        },
        orderBy: { created_at: 'asc' },
        select: { id: true, created_at: true },
    });

    if (!older) return false;

    const current = await prisma.leadPost.findUnique({
        where: { id: savedId },
        select: { created_at: true },
    });

    if (current && older.created_at <= current.created_at) {
        await prisma.leadPost.update({
            where: { id: savedId },
            data: { is_deleted: true, deleted_at: new Date() },
        });
        return true;
    }

    return false;
}
