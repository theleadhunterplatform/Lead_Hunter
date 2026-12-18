import LeadPost from '../models/lead-post.model';
import Keyword from '../models/keyword.model';
import config from '../config';
import { getApifyClient, handleApifyLimitError, recordApifyCommentUsage, updateApifyKeyBalance } from '../utils/apify-client.utils';
import { enqueueLeadQualification } from '../utils/qualification-queue.utils';
import { findExistingLeadPost, isDuplicateKeyError, dedupLeadPostAfterSave } from '../utils/lead-dedup.utils';
import { shouldIngestScrapedPost } from '../utils/scraped-post-gate.utils';
import { splitKeywordPhrases } from '../utils/keyword-phrases.utils';
import {
    extractScrapedContent,
    extractScrapedPostId,
    extractScrapedUrl,
    extractScrapedPostedAt,
    extractScrapedEngagement,
    isPostOlderThanDays,
} from '../utils/scraped-item.utils';
import { extractEmailFromText, extractPhoneFromText } from '../utils/lead-enrichment.utils';

import { SCRAPER_ENGINE_REGISTRY, resolveScraperEnginePlan } from './scraper-engine-registry.service';
import { recordScrapeExecution, getLatestScrapeMetrics } from '../utils/scraper-tool.utils';
import { checkAutomationQuietHours } from '../utils/quiet-hours.utils';

export class ScraperService {
    static async getLastScrapeMetrics() {
        return getLatestScrapeMetrics();
    }

    static async scrapeKeyword(keywordId: string, platform: string, options?: { force?: boolean }) {
        if (!options?.force) {
            const quietHours = await checkAutomationQuietHours();
            if (quietHours.isSuspended) {
                console.log(`🌙 [ScraperService] Quiet hours active — skipping keyword "${keywordId}" on ${platform}`);
                return;
            }
        }

        const kw = await Keyword.findById(keywordId);
        if (!kw) throw new Error(`Keyword ${keywordId} not found`);

        const phrases = splitKeywordPhrases(kw.text);
        if (phrases.length === 0) {
            console.warn(`[ScraperService] Keyword ${keywordId} has no usable search phrases`);
            return;
        }

        if (phrases.length > 1) {
            console.log(
                `[ScraperService] Split keyword into ${phrases.length} phrases for ${platform}`
            );
        }

        for (const phrase of phrases) {
            await this.scrapePhrase(platform, phrase, kw);
        }
    }

    

    private static async scrapeWithApify(platform: string, phrase: string): Promise<any[]> {
        const executeScrape = async (retryCount = 0): Promise<any[]> => {
            const { client, activeKey } = await getApifyClient();
            try {
                let items: any[] = [];
                if (platform === 'linkedin') {
                    const run = await client.actor(config.apify.linkedinActor).call({
                        maxPosts: 20,
                        postedLimit: '24h',
                        searchQueries: [phrase],
                        sortBy: 'date',
                    });
                    const result = await client.dataset(run.defaultDatasetId).listItems();
                    items = result.items || [];
                } else if (platform === 'twitter') {
                    const run = await client.actor('watcher.data/search-x-by-keywords').call({
                        keywords: [phrase],
                        maxItemsPerKeyword: 20,
                        searchType: 'tweets',
                        sortBy: 'latest',
                    });
                    const result = await client.dataset(run.defaultDatasetId).listItems();
                    items = result.items || [];
                } else if (platform === 'reddit') {
                    const run = await client.actor('practicaltools/apify-reddit-api').call({
                        maxItems: 20,
                        searches: [phrase],
                        sort: 'new',
                        time: 'day',
                    });
                    const result = await client.dataset(run.defaultDatasetId).listItems();
                    items = result.items || [];
                } else if (platform === 'threads') {
                    const run = await client.actor('watcher.data/search-threads-by-keywords').call({
                        keywords: [phrase],
                        maxItemsPerKeyword: 20,
                        sortBy: 'latest',
                    });
                    const result = await client.dataset(run.defaultDatasetId).listItems();
                    items = result.items || [];
                }

                if (activeKey) {
                    await recordApifyCommentUsage(activeKey, items.length);
                }
                return items;
            } catch (error: any) {
                await handleApifyLimitError(error, activeKey);
                if (activeKey) {
                    await updateApifyKeyBalance(activeKey).catch(() => {});
                }

                const rawMsg = String(error?.message || error?.data?.message || '').toLowerCase();
                const isTransient = rawMsg.includes('concurrent') || rawMsg.includes('rate limit') || rawMsg.includes('429') || rawMsg.includes('exceed your limit');

                if (retryCount < 2 && isTransient) {
                    console.warn(`⏳ [ScraperService] Apify concurrency ceiling hit for "${phrase}" (${platform}) (attempt ${retryCount + 1}/2). Backing off 10s and retrying...`);
                    await new Promise((r) => setTimeout(r, 10000));
                    return executeScrape(retryCount + 1);
                }

                throw error;
            }
        };

        return executeScrape(0);
    }

    private static async scrapePhrase(platform: string, phrase: string, kw: any) {
        console.log(`🚀 [ScraperService] Processing ${platform} for keyword: "${phrase}"`);

        const engines = await resolveScraperEnginePlan();
        let items: any[] = [];
        let successEngine = '';
        const errors: string[] = [];

        for (const engine of engines) {
            try {
                if (engine === 'apify') {
                    console.log(`[ScraperService] Attempting Apify for "${phrase}" on ${platform}...`);
                    items = await this.scrapeWithApify(platform, phrase);
                    successEngine = 'apify';
                } else {
                    const adapter = SCRAPER_ENGINE_REGISTRY[engine];
                    if (!adapter) continue;

                    const isConfigured = await adapter.isConfigured();
                    if (!isConfigured) {
                        console.log(`[ScraperService] ${engine} not configured, skipping.`);
                        continue;
                    }
                    console.log(`[ScraperService] Attempting ${engine} for "${phrase}" on ${platform}...`);
                    items = await adapter.scrapeKeyword(platform, phrase);
                    successEngine = engine;
                }

                if (items && items.length >= 0) {
                    console.log(`✔ [ScraperService] Successfully retrieved ${items.length} items via ${successEngine}`);
                    break;
                }
            } catch (err: any) {
                console.warn(`⚠️ [ScraperService] Engine "${engine}" failed for "${phrase}" on ${platform}: ${err.message}`);
                errors.push(`${engine}: ${err.message}`);
            }
        }

        if (!successEngine && errors.length > 0) {
            await recordScrapeExecution(engines[0] || 'apify', platform, phrase, 0, 'error', errors.join(' | '));
            throw new Error(`All scraper engines failed for ${platform} "${phrase}": ${errors.join(' | ')}`);
        }

        const activeEngine = successEngine || 'apify';
        await recordScrapeExecution(activeEngine, platform, phrase, items.length, 'success');

        console.log(`[ScraperService] Found ${items.length} items for ${platform}: "${phrase}" (via ${activeEngine})`);

        let skipped = 0;
        let saved = 0;
        for (const item of items) {
            const ingested = await this.processScrapedItem(item, platform, kw, phrase, activeEngine);
            if (!ingested) skipped += 1;
            else saved += 1;
        }

        if (skipped > 0) {
            console.log(
                `[ScraperService] "${phrase}" on ${platform}: saved ${saved}, skipped ${skipped}/${items.length}`
            );
        }
    }

    private static async processScrapedItem(
        item: any,
        platform: string,
        kw: any,
        phrase: string,
        engine = 'apify'
    ): Promise<boolean> {
        const post_id = extractScrapedPostId(item, platform);
        if (!post_id) return false;

        // Age filter: skip posts older than 2 days (48 hours)
        if (isPostOlderThanDays(item, platform, 2)) {
            console.log(`⏭️ [ScraperService] Skip ${platform}/${post_id}: older than 2 days`);
            return false;
        }

        const content = extractScrapedContent(item, platform);
        const gate = shouldIngestScrapedPost(content || '', phrase, platform);
        if (!gate.ok) {
            console.log(`⏭️ [ScraperService] Skip ${platform}/${post_id}: ${gate.reason}`);
            return false;
        }

        const engagement = extractScrapedEngagement(item, platform);
        // Saturated post filter: Skip posts where competition is oversaturated (>100 comments)
        if (engagement.comments > 100) {
            console.log(`⏭️ [ScraperService] Skip ${platform}/${post_id}: oversaturated (${engagement.comments} comments)`);
            return false;
        }

        const url = extractScrapedUrl(item, platform);
        
        let scrapedAuthorUrl: string | undefined = undefined;
        let scrapedAuthorName: string | undefined = undefined;
        if (platform === 'linkedin') {
            const authorObj = typeof item.author === 'object' && item.author !== null ? item.author : {};
            const rawName = authorObj.name || (typeof item.author === 'string' ? item.author : undefined);
            scrapedAuthorName = typeof rawName === 'object' && rawName !== null ? (rawName.name || 'Unknown') : (rawName || 'Unknown');
            scrapedAuthorUrl = authorObj.linkedinUrl || item.authorUrl;
        } else if (platform === 'twitter') {
            const rawAuthor = item.author;
            scrapedAuthorName = typeof rawAuthor === 'object' && rawAuthor !== null
                ? (rawAuthor.name || rawAuthor.handle || '')
                : (typeof rawAuthor === 'string' ? rawAuthor : '');
            scrapedAuthorUrl = typeof rawAuthor === 'object' && rawAuthor !== null
                ? (rawAuthor.url || (rawAuthor.handle ? `https://x.com/${rawAuthor.handle.replace(/^@/, '')}` : undefined))
                : undefined;
        } else if (platform === 'reddit') {
            scrapedAuthorName = item.author || 'Reddit User';
            scrapedAuthorUrl = item.author && item.author !== '[deleted]' ? `https://www.reddit.com/user/${item.author}` : undefined;
        }

        const emailInContent = extractEmailFromText(content);
        const phoneInContent = extractPhoneFromText(content);

        const existingPost = await findExistingLeadPost({
            post_id,
            platform,
            url,
            authorUrl: scrapedAuthorUrl,
            authorName: scrapedAuthorName,
            content,
            email: emailInContent,
            phone: phoneInContent,
        });
        if (existingPost) {
            console.log(`⏭️ [ScraperService] Skip ${platform}/${post_id}: duplicate of existing lead ${existingPost.id || existingPost.post_id}`);
            return false;
        }

        const raw_result = {
            ...(item || {}),
            _scraper_engine: engine,
        };

        const newPostData: any = {
            post_id,
            platform,
            keyword: phrase,
            keyword_id: kw._id,
            status: 'pending',
            raw_result,
            scraper_engine: engine,
            url,
            content,
            engagement,
            posted_at: extractScrapedPostedAt(item, platform),
            ...(emailInContent ? {
                email: emailInContent,
                email_source: 'post_text',
                email_status: 'verified',
            } : {}),
            ...(phoneInContent ? {
                phone: phoneInContent,
                phone_source: 'post_text',
            } : {}),
            contact_info: {
                scraper_engine: engine,
                ...(emailInContent ? { emails: [{ email: emailInContent, source: 'post_text', status: 'verified' }] } : {}),
                ...(phoneInContent ? { phone_numbers: [{ number: phoneInContent, source: 'post_text' }] } : {}),
            },
            ...(emailInContent || phoneInContent ? { enrichment_status: 'found' } : {}),
        };

        if (platform === 'linkedin') {
            const authorObj = typeof item.author === 'object' && item.author !== null ? item.author : {};
            const rawName = authorObj.name || (typeof item.author === 'string' ? item.author : undefined);
            const finalName = typeof rawName === 'object' && rawName !== null ? (rawName.name || 'Unknown') : (rawName || 'Unknown');
            newPostData.author = {
                name: String(finalName || 'Unknown'),
                url: authorObj.linkedinUrl || item.authorUrl,
                publicIdentifier: authorObj.publicIdentifier,
                info: authorObj.info,
                website: authorObj.website,
            };
        } else if (platform === 'twitter') {
            const rawAuthor = item.author;
            const authorName = typeof rawAuthor === 'object' && rawAuthor !== null
                ? (rawAuthor.name || rawAuthor.handle || '')
                : (item.author_name || item.authorName || rawAuthor || '');
            const rawHandle = item.authorUsername || item.userName || (typeof rawAuthor === 'object' ? rawAuthor?.handle : rawAuthor) || '';
            const handle = typeof rawHandle === 'string' ? rawHandle.replace(/^@/, '') : '';
            const finalName = typeof authorName === 'object' && authorName !== null ? (authorName.name || 'Unknown') : (authorName || 'Unknown');
            newPostData.author = {
                name: String(finalName || 'Unknown'),
                handle: handle || undefined,
                url: handle ? `https://x.com/${handle}` : (typeof rawAuthor === 'object' ? rawAuthor?.url : undefined),
            };
        } else if (platform === 'reddit') {
            const rawAuthor = item.author;
            const authorName = typeof rawAuthor === 'object' && rawAuthor !== null
                ? (rawAuthor.name || rawAuthor.handle || '')
                : (item.username || rawAuthor || '');
            const finalName = typeof authorName === 'object' && authorName !== null ? (authorName.name || 'Unknown') : (authorName || 'Unknown');
            newPostData.author = {
                name: String(finalName || 'Unknown'),
                handle: String(finalName || 'Unknown'),
                url: finalName && finalName !== 'Unknown' ? `https://www.reddit.com/user/${finalName}` : (typeof rawAuthor === 'object' ? rawAuthor?.url : undefined),
            };
        } else if (platform === 'threads') {
            const rawAuthor = item.author;
            const handle = item.author_username || (typeof rawAuthor === 'object' ? rawAuthor?.handle : undefined);
            const authorName = typeof rawAuthor === 'object' && rawAuthor !== null
                ? (rawAuthor.name || handle || '')
                : (item.author_name || handle || '');
            const finalName = typeof authorName === 'object' && authorName !== null ? (authorName.name || 'Unknown') : (authorName || 'Unknown');
            newPostData.author = {
                name: String(finalName || 'Unknown'),
                handle: handle,
                url: handle ? `https://www.threads.net/@${String(handle).replace(/^@/, '')}` : (typeof rawAuthor === 'object' ? rawAuthor?.url : undefined),
            };
        }

        try {
            const saved = await LeadPost.create(newPostData, { throwOnDuplicate: true });
            if (saved?._id) {
                const isPostSaveDup = await dedupLeadPostAfterSave(saved._id.toString(), newPostData.content);
                if (isPostSaveDup) {
                    console.log(`⏭️ [ScraperService] Post-save dedup removed ${platform} post: ${post_id}`);
                    return false;
                }
                await enqueueLeadQualification(saved._id.toString());
            }
            console.log(`✨ [ScraperService] New ${platform} post saved: ${post_id}`);
            return true;
        } catch (error) {
            if (!isDuplicateKeyError(error)) throw error;
            return false;
        }
    }
}
