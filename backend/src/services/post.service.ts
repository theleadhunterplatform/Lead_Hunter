import prisma from '../lib/prisma';
import LeadPost from '../models/lead-post.model';
import Claim from '../models/claim.model';
import ErrorResponse from '../utils/error-response.utils';
import { getSetting } from './setting.service';
import { getUserPermissions, hasPermission as checkPermission } from '../utils/rbac.utils';
import { scheduleAutoTrain } from '../utils/auto-train.utils';
import { enqueueLeadQualification } from '../utils/qualification-queue.utils';
import { findExistingLeadPost, isDuplicateKeyError } from '../utils/lead-dedup.utils';
import { enqueueContactEnrichment } from '../utils/enrichment-queue.utils';
import { requestLeadIntelligence } from '../utils/intelligence-queue.utils';
import { enqueueLeadTitling } from '../utils/title-queue.utils';
import { presentLeadForUser } from '../utils/lead-presentation.utils';
import { toApiDoc } from '../utils/serialize.utils';
import { logLeadAction } from '../utils/audit.utils';
import { verifyLeadEmailManually, applyManualLeadContact } from './lead-enrichment.service';
import { reconcileEnrichmentStatusIfStale, shouldEnrichLead } from './enrichment.service';
import { isManuallyLabeled } from '../utils/training-label.utils';
import { isAutoEnrichmentEnabled } from '../utils/automation-settings.utils';
import {
    leadHasContactDetails,
    extractEmailFromText,
    extractPhoneFromText,
} from '../utils/lead-enrichment.utils';
import { assertCanClaimLead } from './plan.service';
import { queueLeadDropNotification } from './whatsapp.service';
import { queueLeadDropEmailAlert } from './lead-alert-email.service';
import { broadcastTelegramLeadAlert, queueTelegramCommunityDropNotification } from './telegram.service';
import { currentPlanMonth } from '../utils/plan.utils';
import Organization from '../models/organization.model';
import { Prisma } from '@prisma/client';

function applyListTabFilter(filter: any, status?: string) {
    if (!status || status === 'all') return;

    if (status === 'review') {
        filter.status = 'relevant';
        filter.review_status = 'awaiting_review';
        filter.has_contact = true;
        return;
    }

    if (status === 'approved') {
        filter.status = 'relevant';
        filter.review_status = 'approved';
        return;
    }

    if (status === 'with_contact') {
        filter.status = 'relevant';
        filter.has_contact = true;
        return;
    }

    if (status === 'relevant') {
        filter.status = 'relevant';
        return;
    }

    filter.status = status;
}

function buildWordSearchOr(word: string) {
    return [
        { 'author.name': { $regex: word, $options: 'i' } },
        { 'author.handle': { $regex: word, $options: 'i' } },
        { 'contact_info.name': { $regex: word, $options: 'i' } },
        { 'contact_info.company_name': { $regex: word, $options: 'i' } },
        { 'contact_info.email': { $regex: word, $options: 'i' } },
        { 'contact_info.phone': { $regex: word, $options: 'i' } },
        { content: { $regex: word, $options: 'i' } },
        { title: { $regex: word, $options: 'i' } },
        { email: { $regex: word, $options: 'i' } },
        { url: { $regex: word, $options: 'i' } },
        { keyword: { $regex: word, $options: 'i' } },
        { niche: { $regex: word, $options: 'i' } },
    ];
}

function applySearchFilter(filter: any, rawSearch?: string) {
    if (!rawSearch) return;
    const normalized = rawSearch.trim().replace(/\s+/g, ' ');
    if (!normalized) return;

    const uuidMatch = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(normalized);
    if (uuidMatch) {
        filter.$or = [{ id: normalized }, { post_id: normalized }];
        return;
    }

    const words = normalized.split(' ').filter(Boolean).slice(0, 4);
    if (words.length <= 1) {
        filter.$or = buildWordSearchOr(normalized);
        return;
    }

    filter.$and = words.map((word) => ({ $or: buildWordSearchOr(word) }));
}

export function buildLeadListFilter(query: {
    status?: string;
    search?: string;
    keyword?: string;
    platform?: string;
}) {
    const filter: any = { is_deleted: false };
    applyListTabFilter(filter, query.status);

    if (query.keyword) {
        filter.keyword = query.keyword;
    }

    if (query.platform && query.platform !== 'all') {
        const platforms = query.platform.split(',').map((p) => p.trim()).filter(Boolean);
        if (platforms.length > 0) {
            filter.platform = { $in: platforms };
        }
    }

    applySearchFilter(filter, query.search);

    return filter;
}

export const bulkRequalifyPosts = async (query: {
    status?: string;
    search?: string;
    keyword?: string;
    platform?: string;
}) => {
    const filter = buildLeadListFilter(query);
    const posts = await LeadPost.find(filter, { lean: true }) as Array<{
        _id: string;
        qualification_reason?: string | null;
        review_status?: string | null;
        claimed_count?: number;
    }>;

    if (posts.length === 0) {
        return { queued: 0, message: 'No leads matched the current filters.' };
    }

    const eligible = posts.filter(
        (post) =>
            !isManuallyLabeled(post.qualification_reason) &&
            post.review_status !== 'approved' &&
            (!post.claimed_count || post.claimed_count === 0)
    );
    const skipped = posts.length - eligible.length;

    if (eligible.length === 0) {
        return {
            queued: 0,
            skipped,
            message: 'All matching leads were manually labeled, approved, or claimed, and were skipped.',
        };
    }

    const ids = eligible.map((post) => post._id.toString());

    await prisma.leadPost.updateMany({
        where: { id: { in: ids } },
        data: {
            status: 'pending',
            qualification_reason: null,
            ai_score: 0,
            review_status: null,
            reviewed_at: null,
            reviewed_by_id: null,
        },
    });

    for (const id of ids) {
        await enqueueLeadQualification(id, { force: true });
    }

    return {
        queued: ids.length,
        skipped,
        message:
            skipped > 0
                ? `${ids.length} lead(s) queued for re-analysis. ${skipped} manual label(s) skipped.`
                : `${ids.length} lead(s) queued for re-analysis.`,
    };
};

export const bulkReEnrichPosts = async (query: {
    status?: string;
    search?: string;
    keyword?: string;
    platform?: string;
}) => {
    const filter = buildLeadListFilter(query);
    filter.status = 'relevant';

    const enrichablePlatforms = ['linkedin', 'threads', 'twitter', 'reddit'];
    if (filter.platform?.$in) {
        filter.platform.$in = filter.platform.$in.filter((platform: string) =>
            enrichablePlatforms.includes(platform)
        );
        if (filter.platform.$in.length === 0) {
            return { queued: 0, message: 'No enrichable leads matched the current filters.' };
        }
    } else {
        filter.platform = { $in: enrichablePlatforms };
    }

    const posts = await LeadPost.find(filter, { lean: true }) as Array<{ _id: string; platform?: string }>;

    if (posts.length === 0) {
        return { queued: 0, message: 'No enrichable leads matched the current filters.' };
    }

    let queued = 0;
    for (const post of posts) {
        const added = await enqueueContactEnrichment(post._id.toString(), {
            status: 'relevant',
            platform: post.platform,
        }, { force: true });
        if (added) queued += 1;
    }

    return {
        queued,
        message: `${queued} lead(s) queued for contact re-enrichment.`,
    };
};

export const reEnrichPost = async (id: string) => {
    const post = await LeadPost.findOne({ _id: id, is_deleted: false });
    if (!post) {
        throw new ErrorResponse(`Post not found with id of ${id}`, 404);
    }

    if (!shouldEnrichLead(post)) {
        throw new ErrorResponse('Contact enrichment only runs for qualified LinkedIn, Threads, X, Reddit, or Manual leads.', 400);
    }

    const added = await enqueueContactEnrichment(
        post._id.toString(),
        { status: 'relevant', platform: post.platform },
        { force: true }
    );

    if (!added) {
        throw new ErrorResponse('This lead cannot be enriched.', 400);
    }

    await LeadPost.findByIdAndUpdate(id, {
        enrichment_status: 'searching',
        enrichment_message: null,
    });

    return { message: 'Contact enrichment queued.' };
};

async function attachReviewerNames(posts: any[]) {
    const reviewerIds = [...new Set(
        posts.map((post) => post.reviewed_by_id).filter(Boolean)
    )] as string[];

    if (reviewerIds.length === 0) {
        return posts.map((post) => ({ ...post, reviewed_by_name: null }));
    }

    const reviewers = await prisma.user.findMany({
        where: { id: { in: reviewerIds } },
        select: { id: true, name: true, email: true },
    });
    const reviewerMap = new Map(
        reviewers.map((user) => [user.id, user.name || user.email || 'Admin'])
    );

    return posts.map((post) => ({
        ...post,
        reviewed_by_name: post.reviewed_by_id ? reviewerMap.get(post.reviewed_by_id) || 'Admin' : null,
    }));
}

export const approveLeadReview = async (
    id: string,
    reviewerId: string,
    audit?: { ipAddress?: string; organizationId?: string }
) => {
    const post = await LeadPost.findOne({ _id: id, is_deleted: false });
    if (!post) {
        throw new ErrorResponse(`Post not found with id of ${id}`, 404);
    }

    if (post.status !== 'relevant') {
        throw new ErrorResponse('Only AI-qualified relevant leads can be approved for release.', 400);
    }

    if (post.review_status === 'approved') {
        throw new ErrorResponse('This lead is already approved.', 400);
    }

    if (!leadHasContactDetails(post)) {
        throw new ErrorResponse(
            'Cannot approve: no contact details found yet. Run enrichment or provide an email, phone, or profile link before approving.',
            400
        );
    }

    const updated = await LeadPost.findByIdAndUpdate(id, {
        review_status: 'approved',
        reviewed_at: new Date(),
        reviewed_by_id: reviewerId,
        is_training_data: true,
    });

    scheduleAutoTrain().catch((err) => console.error('[AutoTrain] Schedule failed:', err.message));

    await logLeadAction(reviewerId, {
        action: 'lead.review.approve',
        resource: 'lead_post',
        resourceId: id,
        organizationId: audit?.organizationId,
        ipAddress: audit?.ipAddress,
        details: {
            post_id: post.post_id,
            platform: post.platform,
            keyword: post.keyword,
        },
    });

    // Trigger automated WhatsApp, Email, and Telegram lead drop alerts
    const nicheOrKeyword = (post as any).niche || (post as any).keyword;
    queueLeadDropNotification(1, nicheOrKeyword);
    queueTelegramCommunityDropNotification(1, nicheOrKeyword);
    queueLeadDropEmailAlert({
        id: (post as any).id || (post as any)._id?.toString?.() || String((post as any)._id),
        title: (post as any).title,
        niche: nicheOrKeyword,
        platform: post.platform,
        content: post.content,
        keyword: post.keyword,
    });
    broadcastTelegramLeadAlert([{
        id: (post as any).id || (post as any)._id?.toString?.() || String((post as any)._id),
        title: (post as any).title,
        niche: nicheOrKeyword,
        platform: post.platform,
        content: post.content,
    }]).catch((err) => console.error('[TelegramService] Alert dispatch failed:', err.message));

    return updated;
};

export const rejectLeadReview = async (
    id: string,
    reviewerId: string,
    audit?: { ipAddress?: string; organizationId?: string }
) => {
    const post = await LeadPost.findOne({ _id: id, is_deleted: false });
    if (!post) {
        throw new ErrorResponse(`Post not found with id of ${id}`, 404);
    }

    const updated = await LeadPost.findByIdAndUpdate(id, {
        status: 'irrelevant',
        review_status: 'rejected',
        qualification_reason: 'Rejected during admin review.',
        is_training_data: true,
        reviewed_at: new Date(),
        reviewed_by_id: reviewerId,
    });

    scheduleAutoTrain().catch((err) => console.error('[AutoTrain] Schedule failed:', err.message));

    await logLeadAction(reviewerId, {
        action: 'lead.review.reject',
        resource: 'lead_post',
        resourceId: id,
        organizationId: audit?.organizationId,
        ipAddress: audit?.ipAddress,
        details: {
            post_id: post.post_id,
            platform: post.platform,
            keyword: post.keyword,
        },
    });

    return updated;
};

export const regenerateLeadIntelligence = async (id: string) => {
    const post = await LeadPost.findOne({ _id: id, is_deleted: false });
    if (!post) {
        throw new ErrorResponse(`Post not found with id of ${id}`, 404);
    }

    if (post.status !== 'relevant') {
        throw new ErrorResponse('Only relevant leads can generate intelligence reports.', 400);
    }

    if (!leadHasContactDetails(post)) {
        throw new ErrorResponse('Add contact details before generating intelligence.', 400);
    }

    const result = await requestLeadIntelligence(id, { force: true });
    const refreshed = await LeadPost.findById(id);

    return {
        post: refreshed || post,
        mode: result.mode,
    };
};

export const bulkApproveLeadReviews = async (
    query: {
        status?: string;
        search?: string;
        keyword?: string;
        platform?: string;
    },
    reviewerId: string,
    audit?: { ipAddress?: string; organizationId?: string }
) => {
    const filter = buildLeadListFilter(query);
    filter.status = 'relevant';
    filter.review_status = 'awaiting_review';
    filter.has_contact = true;

    const posts = await LeadPost.find(filter, { lean: true }) as Array<{
        _id: string;
        intelligence?: string;
        email?: string | null;
        enrichment_status?: string | null;
        contact_info?: { emails?: Array<{ email?: string }>; phone_numbers?: Array<{ number?: string }> };
    }>;

    if (posts.length === 0) {
        return { approved: 0, skipped: 0, message: 'No leads awaiting approval with contact details matched the current filters.' };
    }

    const withContact = posts.filter((post) => leadHasContactDetails(post));
    const skipped = posts.length - withContact.length;

    if (withContact.length === 0) {
        return {
            approved: 0,
            skipped,
            message: `${skipped} lead(s) skipped — none have contact details yet. Run enrichment first.`,
        };
    }

    const ids = withContact.map((post) => post._id.toString());

    await prisma.leadPost.updateMany({
        where: { id: { in: ids } },
        data: {
            review_status: 'approved',
            reviewed_at: new Date(),
            reviewed_by_id: reviewerId,
            is_training_data: true,
        },
    });

    const approved = withContact.length;

    scheduleAutoTrain().catch((err) => console.error('[AutoTrain] Schedule failed:', err.message));

    await logLeadAction(reviewerId, {
        action: 'lead.review.bulk_approve',
        resource: 'lead_post',
        organizationId: audit?.organizationId,
        ipAddress: audit?.ipAddress,
        details: { count: approved, skipped, filters: query },
    });

    // Trigger automated WhatsApp and Email lead drop alerts
    if (approved > 0) {
        const niches = withContact
            .map((p) => (p as any).niche || (p as any).keyword)
            .filter(Boolean);
        queueLeadDropNotification(approved, niches);
        queueTelegramCommunityDropNotification(approved, niches);
        queueLeadDropEmailAlert(
            withContact.map((p) => ({
                id: (p as any).id || (p as any)._id?.toString?.() || String((p as any)._id),
                title: (p as any).title,
                niche: (p as any).niche || (p as any).keyword,
                platform: (p as any).platform || 'linkedin',
                content: (p as any).content || '',
                keyword: (p as any).keyword,
            }))
        );
        broadcastTelegramLeadAlert(
            withContact.map((p) => ({
                id: (p as any).id || (p as any)._id?.toString?.() || String((p as any)._id),
                title: (p as any).title,
                niche: (p as any).niche || (p as any).keyword,
                platform: (p as any).platform || 'linkedin',
                content: (p as any).content || '',
            }))
        ).catch((err) => console.error('[TelegramService] Bulk alert dispatch failed:', err.message));
    }

    const skipNote = skipped > 0 ? ` ${skipped} skipped (no contact details).` : '';

    return {
        approved,
        skipped,
        message: `${approved} lead(s) approved and queued for intelligence reports.${skipNote}`,
    };
};

export const bulkApproveLeadReviewsByIds = async (
    ids: string[],
    reviewerId: string,
    audit?: { ipAddress?: string; organizationId?: string }
) => {
    const uniqueIds = [...new Set(ids.filter(Boolean).map(String))];
    if (uniqueIds.length === 0) {
        throw new ErrorResponse('No lead IDs provided', 400);
    }

    const posts = await LeadPost.find(
        {
            _id: { $in: uniqueIds },
            is_deleted: false,
            status: 'relevant',
            review_status: 'awaiting_review',
        },
        { lean: true }
    ) as Array<{
        _id: string;
        intelligence?: string;
        email?: string | null;
        enrichment_status?: string | null;
        contact_info?: { emails?: Array<{ email?: string }>; phone_numbers?: Array<{ number?: string }> };
    }>;

    const withContact = posts.filter((post) => leadHasContactDetails(post));
    const skipped = uniqueIds.length - withContact.length;

    if (withContact.length === 0) {
        return {
            approved: 0,
            skipped: uniqueIds.length,
            message: 'No selected leads could be approved — they must be awaiting review with contact details.',
        };
    }

    const approveIds = withContact.map((post) => post._id.toString());

    await prisma.leadPost.updateMany({
        where: { id: { in: approveIds } },
        data: {
            review_status: 'approved',
            reviewed_at: new Date(),
            reviewed_by_id: reviewerId,
            is_training_data: true,
        },
    });

    scheduleAutoTrain().catch((err) => console.error('[AutoTrain] Schedule failed:', err.message));

    await logLeadAction(reviewerId, {
        action: 'lead.review.bulk_approve',
        resource: 'lead_post',
        organizationId: audit?.organizationId,
        ipAddress: audit?.ipAddress,
        details: { count: withContact.length, skipped, ids: approveIds },
    });

    // Trigger automated WhatsApp and Email lead drop alerts
    if (withContact.length > 0) {
        const niches = withContact
            .map((p) => (p as any).niche || (p as any).keyword)
            .filter(Boolean);
        queueLeadDropNotification(withContact.length, niches);
        queueTelegramCommunityDropNotification(withContact.length, niches);
        queueLeadDropEmailAlert(
            withContact.map((p) => ({
                id: (p as any).id || (p as any)._id?.toString?.() || String((p as any)._id),
                title: (p as any).title,
                niche: (p as any).niche || (p as any).keyword,
                platform: (p as any).platform || 'linkedin',
                content: (p as any).content || '',
                keyword: (p as any).keyword,
            }))
        );
        broadcastTelegramLeadAlert(
            withContact.map((p) => ({
                id: (p as any).id || (p as any)._id?.toString?.() || String((p as any)._id),
                title: (p as any).title,
                niche: (p as any).niche || (p as any).keyword,
                platform: (p as any).platform || 'linkedin',
                content: (p as any).content || '',
            }))
        ).catch((err) => console.error('[TelegramService] Bulk alert dispatch failed:', err.message));
    }

    const skipNote = skipped > 0 ? ` ${skipped} skipped (not awaiting approval or missing contact).` : '';

    return {
        approved: withContact.length,
        skipped,
        message: `${withContact.length} selected lead(s) approved.${skipNote}`,
    };
};

export const bulkDeletePosts = async (
    ids: string[],
    reviewerId: string,
    audit?: { ipAddress?: string; organizationId?: string }
) => {
    const uniqueIds = [...new Set(ids.filter(Boolean).map(String))];
    if (uniqueIds.length === 0) {
        throw new ErrorResponse('No lead IDs provided', 400);
    }

    const posts = await LeadPost.find(
        { _id: { $in: uniqueIds }, is_deleted: false },
        { lean: true }
    ) as Array<{ _id: string; post_id: string; platform: string; keyword: string }>;

    if (posts.length === 0) {
        return { deleted: 0, message: 'No matching leads found to delete.' };
    }

    const deleteIds = posts.map((post) => post._id.toString());

    // Soft delete — remove from active feeds while preserving user claim history
    await prisma.leadPost.updateMany({
        where: { id: { in: deleteIds } },
        data: { is_deleted: true },
    });

    await logLeadAction(reviewerId, {
        action: 'lead.bulk_delete',
        resource: 'lead_post',
        organizationId: audit?.organizationId,
        ipAddress: audit?.ipAddress,
        details: { count: deleteIds.length, ids: deleteIds },
    });

    return {
        deleted: deleteIds.length,
        message: `${deleteIds.length} lead(s) deleted.`,
    };
};

export const bulkRejectLeadReviews = async (
    query: {
        status?: string;
        search?: string;
        keyword?: string;
        platform?: string;
    },
    reviewerId: string,
    audit?: { ipAddress?: string; organizationId?: string }
) => {
    const filter = buildLeadListFilter(query);
    filter.status = 'relevant';
    filter.review_status = 'awaiting_review';

    const posts = await LeadPost.find(filter, { lean: true }) as Array<{ _id: string }>;

    if (posts.length === 0) {
        return { rejected: 0, message: 'No leads awaiting review matched the current filters.' };
    }

    const ids = posts.map((post) => post._id.toString());

    await prisma.leadPost.updateMany({
        where: { id: { in: ids } },
        data: {
            status: 'irrelevant',
            review_status: 'rejected',
            qualification_reason: 'Rejected during bulk admin review.',
            is_training_data: true,
            reviewed_at: new Date(),
            reviewed_by_id: reviewerId,
        },
    });

    scheduleAutoTrain().catch((err) => console.error('[AutoTrain] Schedule failed:', err.message));

    await logLeadAction(reviewerId, {
        action: 'lead.review.bulk_reject',
        resource: 'lead_post',
        organizationId: audit?.organizationId,
        ipAddress: audit?.ipAddress,
        details: { count: ids.length, filters: query },
    });

    return {
        rejected: ids.length,
        message: `${ids.length} lead(s) rejected and moved to noise.`,
    };
};

export const getAllPosts = async (currentUser: any, query: {
    page?: number;
    limit?: number;
    status?: string;
    search?: string;
    keyword?: string;
    platform?: string;
}) => {
    // Check for lead access enabled (org managers can disable hunting for a member)
    if (currentUser.lead_access_enabled === false) {
        const accessPerms = await getUserPermissions(currentUser.id, currentUser.organization?.toString());
        if (!checkPermission(accessPerms, '*') && !checkPermission(accessPerms, 'system:admin')) {
            throw new ErrorResponse('Lead access is disabled for your account. Contact your manager.', 403);
        }
    }

    const permissions = await getUserPermissions(currentUser.id, currentUser.organization?.toString());
    const isInternal = checkPermission(permissions, '*') || checkPermission(permissions, 'system:admin');

    const page = Number(query.page) || 1;
    const limit = Number(query.limit) || 20;
    const skip = (page - 1) * limit;

    const filter: any = { is_deleted: false };

    // Security Filter: External users only see admin-approved leads.
    // Intelligence may still be generating; claim requires a completed report.
    if (!isInternal) {
        filter.status = 'relevant';
        filter.review_status = 'approved';
    } else if (query.status && query.status !== 'all') {
        applyListTabFilter(filter, query.status);
    }

    // Keyword filter
    if (query.keyword) {
        filter.keyword = query.keyword;
    }

    // Platform filter
    if (query.platform && query.platform !== 'all') {
        const platforms = query.platform.split(',').map(p => p.trim());
        if (platforms.length > 0) {
            filter.platform = { $in: platforms };
        }
    }

    // Search logic (case-insensitive across author name/handle, contact_info, content, title, email, url, keyword, niche)
    applySearchFilter(filter, query.search);

    const sort: Record<string, number> = !isInternal
        ? { claimed_count: 1, reviewed_at: -1, updated_at: -1, created_at: -1 }
        : { reviewed_at: -1, updated_at: -1, created_at: -1 };

    const posts = await LeadPost.find(filter, {
        sort,
        skip,
        limit,
        lean: true,
    });

    const postsWithReviewers = await attachReviewerNames(posts);

    if (isInternal) {
        await Promise.all(
            postsWithReviewers.map(async (post) => {
                const corrected = await reconcileEnrichmentStatusIfStale(post._id.toString(), post);
                if (corrected) post.enrichment_status = corrected;
            })
        );
    }

    // Check which posts are claimed by the current user
    const userClaims = await Claim.find({ userId: currentUser.id, leadId: { $in: postsWithReviewers.map(p => p._id) } });
    const claimedIds = new Set(userClaims.map(c => c.leadId.toString()));

    const postsWithClaimed = postsWithReviewers.map(post => {
        const isClaimed = claimedIds.has(post._id.toString());
        return presentLeadForUser(post, { isInternal, isClaimed });
    });

    const total = await LeadPost.countDocuments(filter);
    
    // For status counts, always use the base filter but respect isInternal for showing pending counts
    const baseFilter = { ...filter };
    delete baseFilter.status;
    delete baseFilter.review_status;
    delete baseFilter.intelligence;
    delete baseFilter.enrichment_status;
    delete baseFilter.has_contact;

    const reviewFilter = {
        ...baseFilter,
        status: 'relevant',
        review_status: 'awaiting_review',
        has_contact: true,
    };

    const [allCount, irrelevantCount, relevantCount, withContactCount, approvedCount, pendingCount, reviewCount] =
        await Promise.all([
        LeadPost.countDocuments(baseFilter),
            LeadPost.countDocuments({ ...baseFilter, status: 'irrelevant' }),
            LeadPost.countDocuments({ ...baseFilter, status: 'relevant' }),
            LeadPost.countDocuments({ ...baseFilter, status: 'relevant', has_contact: true }),
            LeadPost.countDocuments({ ...baseFilter, status: 'relevant', review_status: 'approved' }),
        LeadPost.countDocuments({ ...baseFilter, status: 'pending' }),
            LeadPost.countDocuments(reviewFilter),
    ]);

    return {
        posts: postsWithClaimed,
        total,
        page,
        pages: Math.ceil(total / limit),
        counts: {
            all: allCount,
            irrelevant: isInternal ? irrelevantCount : 0,
            relevant: isInternal ? relevantCount : 0,
            with_contact: isInternal ? withContactCount : 0,
            approved: approvedCount,
            pending: isInternal ? pendingCount : 0,
            review: isInternal ? reviewCount : 0,
        }
    };
};

export const getPostById = async (id: string) => {
    const post = await LeadPost.findOne({ _id: id, is_deleted: false }, { lean: true });
    if (!post) {
        throw new ErrorResponse(`Post not found with id of ${id}`, 404);
    }

    return post;
};

export const getPostForUser = async (currentUser: any, id: string) => {
    const post = await getPostById(id);
    
    const permissions = await getUserPermissions(currentUser.id, currentUser.organization?.toString());
    const isInternal = checkPermission(permissions, '*') || checkPermission(permissions, 'system:admin');

    if (
        !isInternal &&
        (post.status !== 'relevant' || post.review_status !== 'approved')
    ) {
        throw new ErrorResponse('Post not found with id of ' + id, 404);
    }
    
    // Check if claimed
    const isClaimed = await Claim.exists({ userId: currentUser.id, leadId: id });

    return presentLeadForUser(post, { isInternal, isClaimed: !!isClaimed });
};
export const updatePostLabel = async (
    id: string,
    data: { status?: string; is_training_data?: boolean },
    reviewerId?: string
) => {
    const updateData: any = { ...data };

    if (data.status === 'relevant') {
        updateData.qualification_reason = 'Manually marked as a good lead by admin.';
        updateData.is_training_data = true;
    } else if (data.status === 'irrelevant') {
        updateData.qualification_reason = 'Manually marked as not a lead by admin.';
        updateData.is_training_data = true;
        updateData.review_status = 'rejected';
        updateData.reviewed_at = new Date();
        if (reviewerId) updateData.reviewed_by_id = reviewerId;
    } else if (data.status === 'pending') {
        updateData.qualification_reason = null;
        updateData.ai_score = 0;
        updateData.review_status = null;
        updateData.reviewed_at = null;
        updateData.reviewed_by_id = null;
    }

    const post = await LeadPost.findOneAndUpdate(
        { _id: id, is_deleted: false },
        updateData,
        { returnDocument: 'after', runValidators: true }
    );

    if (!post) {
        throw new ErrorResponse(`Post not found with id of ${id}`, 404);
    }

    if (data.status === 'relevant') {
        const hasContact = leadHasContactDetails(post);
        if (hasContact) {
            await LeadPost.findByIdAndUpdate(post._id.toString(), {
                review_status: 'approved',
                reviewed_at: new Date(),
                reviewed_by_id: reviewerId || null,
            });
            post.review_status = 'approved';
        } else if (post.review_status !== 'approved' && (!post.claimed_count || post.claimed_count === 0)) {
            await LeadPost.findByIdAndUpdate(post._id.toString(), {
                review_status: 'awaiting_review',
                reviewed_at: null,
                reviewed_by_id: null,
            });
            post.review_status = 'awaiting_review';
        }
    }

    if (data.status === 'relevant' || data.status === 'irrelevant') {
        scheduleAutoTrain({ force: true }).catch((err) => console.error('[AutoTrain] Schedule failed:', err.message));
    }

    if (data.status === 'relevant') {
        if (shouldEnrichLead(post) && !leadHasContactDetails(post)) {
            await LeadPost.findByIdAndUpdate(post._id.toString(), {
                enrichment_status: 'pending',
                enrichment_message: null,
            });
            post.enrichment_status = 'pending';

            if (await isAutoEnrichmentEnabled()) {
                await enqueueContactEnrichment(post._id.toString(), {
                    status: 'relevant',
                    platform: post.platform,
                });
            }
        }

        if (leadHasContactDetails(post)) {
            if (!post.title) {
                await enqueueLeadTitling(post._id.toString()).catch(() => undefined);
            }
            if (!post.intelligence) {
                await requestLeadIntelligence(post._id.toString()).catch(() => undefined);
            }
        }
    }

    return post;
};

export const requalifyPost = async (id: string) => {
    const post = await LeadPost.findOne({ _id: id, is_deleted: false }, { lean: true }) as {
        qualification_reason?: string | null;
        review_status?: string | null;
        claimed_count?: number;
    } | null;
    if (!post) {
        throw new ErrorResponse(`Post not found with id of ${id}`, 404);
    }

    if (isManuallyLabeled(post.qualification_reason)) {
        throw new ErrorResponse('This lead was manually labeled. Change the label instead of re-analysing.', 400);
    }

    if (post.claimed_count && post.claimed_count > 0) {
        throw new ErrorResponse('This lead has already been claimed by users and cannot be re-qualified.', 400);
    }

    if (post.review_status === 'approved') {
        throw new ErrorResponse('This lead is already approved. To re-qualify, reject or un-approve it first.', 400);
    }

    await LeadPost.findByIdAndUpdate(id, {
        status: 'pending',
        qualification_reason: null,
        ai_score: 0,
        review_status: null,
        reviewed_at: null,
        reviewed_by_id: null,
    });
    await enqueueLeadQualification(id);

    return { message: 'Lead queued for AI qualification' };
};

export const updatePost = async (id: string, data: any) => {
    const post = await LeadPost.findOneAndUpdate(
        { _id: id, is_deleted: false },
        data,
        { returnDocument: 'after', runValidators: true }
    );

    if (!post) {
        throw new ErrorResponse(`Post not found with id of ${id}`, 404);
    }

    return post;
};

export const verifyLeadEmail = async (id: string) => verifyLeadEmailManually(id);

export const setManualLeadContact = async (
    id: string,
    data: {
        email?: string;
        phone?: string;
        profile_url?: string;
        profileUrl?: string;
        authorUrl?: string;
        note?: string;
        credit_cost?: number | null;
        creditCost?: number | null;
    },
    actorId: string,
    audit?: { ipAddress?: string; organizationId?: string }
) => {
    const post = await applyManualLeadContact(id, data);

    await logLeadAction(actorId, {
        action: 'lead.contact.manual',
        resource: 'lead_post',
        resourceId: id,
        organizationId: audit?.organizationId,
        ipAddress: audit?.ipAddress,
        details: {
            email: data.email?.trim() || null,
            phone: data.phone?.trim() ? '[redacted]' : null,
            profile_url: (data.profile_url || data.profileUrl || data.authorUrl)?.trim() || null,
            note: data.note?.trim() || null,
            credit_cost: data.credit_cost ?? data.creditCost ?? null,
        },
    });

    return post;
};

export const createManualPost = async (data: {
    content: string;
    keyword: string;
    authorName?: string;
    authorUrl?: string;
    imageUrl?: string;
    platform?: 'linkedin' | 'twitter' | 'reddit' | 'manual';
    credit_cost?: number | null;
    creditCost?: number | null;
    email?: string | null;
    phone?: string | null;
    status?: string;
    ai_score?: number;
}) => {
    const platform = data.platform || 'manual';

    const detectedEmail = data.email || extractEmailFromText(data.content);
    const detectedPhone = data.phone || extractPhoneFromText(data.content);
    const authorUrl = data.authorUrl;

    const existing = await findExistingLeadPost({
        platform,
        crossPlatform: true,
        content: data.content,
        url: authorUrl,
        authorUrl,
        authorName: data.authorName,
        email: detectedEmail,
        phone: detectedPhone,
    });
    if (existing) {
        const existingDate = existing.created_at ? new Date(existing.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : 'earlier';
        const existingTitle = existing.title || (existing.author as any)?.name || 'Previous Lead';
        const error = new Error(`Duplicate lead detected! An identical or matching requirement already exists: "${existingTitle}" from ${existingDate} (${existing.platform || 'platform'}).`);
        (error as any).statusCode = 409;
        (error as any).existingId = (existing as any)._id?.toString() || (existing as any).id;
        throw error;
    }

    // Generate a unique ID for manual posts
    const postId = `manual-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;

    try {
    const hasContact = Boolean(data.email || data.phone || data.authorUrl);
    const post = await LeadPost.create({
        post_id: postId,
        url: 'manual://' + postId, // Mock URL for manual entries
        content: data.content,
        platform,
        author: {
            name: data.authorName || 'Manual Entry',
            id: 'manual',
            url: data.authorUrl || '#'
        },
        posted_at: {
            timestamp: Date.now(),
            date: new Date(),
            posted_ago_short: 'Just now',
            posted_ago_text: 'Manually added'
        },
        engagement: {
            likes: 0,
            comments: 0,
            shares: 0
        },
        keyword: data.keyword,
        status: data.status || 'pending',
        source: 'manual',
        image_url: data.imageUrl,
        is_training_data: true,
        ai_score: data.ai_score ?? 0,
        credit_cost: data.credit_cost ?? data.creditCost ?? null,
        email: data.email || null,
        contact_info: hasContact ? {
            email: data.email || undefined,
            emails: data.email ? [{
                email: data.email,
                found_by: [],
                email_status: 'unverified',
                email_source: 'manual',
                find_note: 'Manually added by admin',
                verification_note: 'Not API-verified — manually pasted.',
                verified_by: [],
                is_primary: true,
            }] : [],
            phone: data.phone || undefined,
            phone_numbers: data.phone ? [{
                number: data.phone,
                type: 'unknown',
                source: 'manual',
                is_primary: true,
            }] : [],
            profile_url: data.authorUrl || undefined,
            email_source: data.email ? 'manual' : undefined,
            phone_source: data.phone ? 'manual' : undefined,
        } : {},
        enrichment_status: hasContact ? 'found' : undefined,
        enrichment_message: hasContact ? (data.email || data.phone ? 'Contact details added manually.' : 'Profile link attached.') : undefined,
    });

    if (post?._id) {
        await enqueueLeadQualification(post._id.toString());
        if (hasContact) {
            requestLeadIntelligence(post._id.toString()).catch((err) =>
                console.warn(`[ManualLead] Intel enqueue failed for ${post._id}:`, err?.message || err)
            );
            enqueueLeadTitling(post._id.toString()).catch((err) =>
                console.warn(`[ManualLead] Titling enqueue failed for ${post._id}:`, err?.message || err)
            );
        }
    }

    return post;
    } catch (error) {
        if (isDuplicateKeyError(error)) {
            const dup = await findExistingLeadPost({ platform, content: data.content });
            if (dup) return dup;
        }
        throw error;
    }
};

export const deletePost = async (id: string) => {
    const post = await LeadPost.findById(id);

    if (!post) {
        throw new ErrorResponse(`Post not found with id of ${id}`, 404);
    }

    // Soft delete — remove from active feeds while preserving user claim history
    await prisma.leadPost.update({
        where: { id },
        data: { is_deleted: true },
    });

    return post;
};

export const claimPost = async (postId: string, userId: string) => {
    const post = await LeadPost.findOne({ _id: postId, is_deleted: false });
    if (!post) {
        throw new ErrorResponse('Lead not found.', 404);
    }

    const permissions = await getUserPermissions(userId);
    const isInternal = checkPermission(permissions, '*') || checkPermission(permissions, 'system:admin');

    // Ensure it's actually a lead approved for release
    if (
        post.status !== 'relevant'
        || post.review_status !== 'approved'
        || (!isInternal && !post.intelligence)
    ) {
        throw new ErrorResponse('Only admin-approved leads with generated intelligence can be claimed.', 400);
    }

    // 1. Check if lead already claimed by this user
    const existingClaim = await Claim.findOne({ userId, leadId: postId });
    if (existingClaim) {
        throw new ErrorResponse('You have already claimed this lead.', 400);
    }

    // 2. Check claim limit and 48-hour age
    const limitSetting = await getSetting('max_claims_per_lead');
    const maxClaims = limitSetting ? Number(limitSetting) : 25;

    const approvedOrLiveDate = (post as any).reviewed_at || (post as any).approved_at || (post as any).updated_at || post.created_at;
    const isExpired48h = approvedOrLiveDate
        ? Date.now() - new Date(approvedOrLiveDate).getTime() >= 48 * 60 * 60 * 1000
        : false;

    if (post.claimed_count >= maxClaims || isExpired48h) {
        throw new ErrorResponse(
            isExpired48h
                ? 'This lead has expired (older than 48 hours).'
                : `This lead has reached its maximum claim limit (${maxClaims} users).`,
            400
        );
    }

    // 3. Check user roles and tokens (plan-aware)
    const { user, tokenCost } = await assertCanClaimLead(userId, { isInternal });

    // 4. Atomically deduct tokens + create claim + bump claimed_count
    const userIdStr = userId.toString();
    const planStateKey = `user_plan_state_${userIdStr}`;

    try {
        const result = await prisma.$transaction(async (tx) => {
            const existing = await tx.claim.findFirst({
                where: { userId: userIdStr, leadId: postId },
            });
            if (existing) {
                throw new ErrorResponse('You have already claimed this lead.', 400);
            }

            const lead = await tx.leadPost.findFirst({
                where: { id: postId, is_deleted: false },
            });
            if (!lead) {
                throw new ErrorResponse('Lead not found.', 404);
            }
            if (lead.claimed_count >= maxClaims) {
                throw new ErrorResponse(
                    `This lead has reached its maximum claim limit (${maxClaims} users).`,
                    400
                );
            }

            if (tokenCost > 0) {
                const decremented = await tx.user.updateMany({
                    where: { id: userIdStr, tokens: { gte: tokenCost } },
                    data: { tokens: { decrement: tokenCost } },
                });
                if (decremented.count !== 1) {
                    throw new ErrorResponse(
                        `Insufficient tokens to claim this lead. Need ${tokenCost}.`,
                        403
                    );
                }
            }

            const claim = await tx.claim.create({
                data: {
                    userId: userIdStr,
                    leadId: postId,
                    token_cost: tokenCost,
                    status: 'new',
                    notes: '',
                },
            });

            const bumped = await tx.leadPost.updateMany({
                where: { id: postId, claimed_count: { lt: maxClaims } },
                data: { claimed_count: { increment: 1 } },
            });
            if (bumped.count !== 1) {
                throw new ErrorResponse(
                    `This lead has reached its maximum claim limit (${maxClaims} users).`,
                    400
                );
            }

            const month = currentPlanMonth();
            const existingState = await tx.setting.findFirst({
                where: { key: planStateKey, is_deleted: false },
            });
            let claimsThisMonth = 1;
            const rawValue = existingState?.value as { refill_month?: string; claims_this_month?: number } | null;
            if (rawValue && typeof rawValue === 'object' && rawValue.refill_month === month) {
                claimsThisMonth = (Number(rawValue.claims_this_month) || 0) + 1;
            }

            await tx.setting.upsert({
                where: { key: planStateKey },
                update: {
                    value: { refill_month: month, claims_this_month: claimsThisMonth },
                    is_deleted: false,
                    deleted_at: null,
                },
                create: {
                    key: planStateKey,
                    value: { refill_month: month, claims_this_month: claimsThisMonth },
                    description: 'User plan monthly usage state',
                },
            });

            const updatedUser = await tx.user.findUnique({ where: { id: userIdStr } });
            const updatedLead = await tx.leadPost.findUnique({ where: { id: postId } });

    return {
        claim,
                post: updatedLead,
                remaining_tokens: updatedUser?.tokens ?? 0,
            };
        });

        return {
            post: presentLeadForUser(toApiDoc(result.post as any), {
                isInternal: false,
                isClaimed: true,
            }),
            claim: {
                ...result.claim,
                _id: result.claim.id,
            },
            remaining_tokens: result.remaining_tokens,
            plan: user.plan,
        };
    } catch (error: any) {
        if (error instanceof ErrorResponse) throw error;
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
            throw new ErrorResponse('You have already claimed this lead.', 400);
        }
        throw error;
    }
};

export const getClaimedPosts = async (
    userId: string,
    query: { page?: number; limit?: number; orgId?: string }
) => {
    const page = Number(query.page) || 1;
    const limit = Number(query.limit) || 20;
    const skip = (page - 1) * limit;
    const userIdStr = userId.toString();

    const filter: any = { userId: userIdStr };
    
    // If orgId is provided, show all claims for that organization (membership required)
    if (query.orgId) {
        const orgId = query.orgId.toString();
        const org = await Organization.findById(orgId);
        if (!org) {
            throw new ErrorResponse('Organization not found.', 404);
        }

        const requester = await prisma.user.findUnique({
            where: { id: userIdStr },
            select: { organizationId: true },
        });
        const globalPerms = await getUserPermissions(userIdStr, null);
        const isPlatformAdmin =
            checkPermission(globalPerms, '*') || checkPermission(globalPerms, 'system:admin');
        const isOrgMember = requester?.organizationId === orgId;
        const isOrgOwner = org.ownerId?.toString() === userIdStr;

        if (!isPlatformAdmin && !isOrgMember && !isOrgOwner) {
            throw new ErrorResponse('Not authorized to view claims for this organization.', 403);
        }

        const orgUsers = await prisma.user.findMany({
            where: { organizationId: orgId },
            select: { id: true },
        });
        const userIds = orgUsers.map((u) => u.id);
        if (isOrgOwner && !userIds.includes(userIdStr)) {
            userIds.push(userIdStr);
        }
        filter.userId = { $in: userIds };
    }

    const claims = await Claim.find(filter, {
        sort: { createdAt: -1 },
        skip,
        limit,
        populate: 'leadId',
    });

    const total = await Claim.countDocuments(filter);
    
    return {
        posts: claims,
        total,
        page,
        pages: Math.ceil(total / limit),
    };
};
