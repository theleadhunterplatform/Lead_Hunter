import Keyword from '../models/keyword.model';
import prisma from '../lib/prisma';
import { scraperQueue } from '../queues';
import { checkAutomationQuietHours } from '../utils/quiet-hours.utils';
import { getAllPacingStates, isPacingDue } from './smart-pacing.service';

/** Enqueue keyword + watchlist scrape jobs (used by cron and automation toggle). */
export async function runScraperProducerJob(options?: { force?: boolean }): Promise<{ keywords: number; targets: number }> {
    if (!options?.force) {
        const quietHours = await checkAutomationQuietHours();
        if (quietHours.isSuspended) {
            console.log(quietHours.message);
            return { keywords: 0, targets: 0 };
        }
    }

    console.log('📡 [KeywordScrape] Auto-scrape producer started — uses Smart Target Pacing');

    const pacingMap = options?.force ? {} : await getAllPacingStates();

    const activeKeywords = await Keyword.find({
        is_active: true,
        is_deleted: false,
    });

    if (activeKeywords.length === 0) {
        console.log('[KeywordScrape] No active keywords found.');
    } else {
        console.log(`📡 [KeywordScrape] Found ${activeKeywords.length} active keyword(s). Enqueueing due jobs...`);

        for (const kw of activeKeywords) {
            const pKey = `keyword:${kw._id}`;
            if (!options?.force && !isPacingDue(pKey, pacingMap)) {
                const st = pacingMap[pKey];
                console.log(`  ⏭ [SmartTargetPacing] Skip keyword "${kw.text}" (${st?.tier} · next ${st?.next_run_at})`);
                continue;
            }

            const platforms = kw.platforms?.length ? kw.platforms : ['linkedin'];
            console.log(`  · "${kw.text}" → platforms: [${platforms.join(', ')}]`);

            for (const platform of platforms) {
                // 25-minute cycle slot: deduplicates within the same cycle,
                // while allowing the 30-minute auto-scrape schedule to run continuously.
                const cycleSlot = Math.floor(Date.now() / (25 * 60 * 1000));
                const jobId = `scrape-${platform}-${kw._id}-${cycleSlot}`;

                await scraperQueue.add(
                    `scrape-${platform}-${kw.text}`,
                    {
                        keywordId: kw._id,
                        platform,
                        keywordText: kw.text,
                    },
                    {
                        jobId,
                        removeOnComplete: { age: 60 * 60 * 2 },
                    }
                );

                console.log(`  + [${platform}] queued "${kw.text}"`);
            }
        }
    }

    const activeTargets = await prisma.sourceProfile.findMany({
        where: { is_active: true, platform: 'linkedin' },
    });

    if (activeTargets.length === 0) {
        console.log('[KeywordScrape] No active watchlist targets found.');
    } else {
        console.log(
            `📡 [WatchlistScrape] Found ${activeTargets.length} active LinkedIn target(s). Enqueueing jobs...`
        );

        for (const target of activeTargets) {
            const pKey = `target:${target.id}`;
            if (!options?.force && !isPacingDue(pKey, pacingMap)) {
                const st = pacingMap[pKey];
                console.log(`  ⏭ [SmartTargetPacing] Skip target "${target.name}" (${st?.tier} · next ${st?.next_run_at})`);
                continue;
            }

            const cycleSlot = Math.floor(Date.now() / (25 * 60 * 1000));
            const jobId = `scrape-target-${target.id}-${cycleSlot}`;

            await scraperQueue.add(
                `scrape-target-${target.name}`,
                {
                    type: 'target',
                    targetId: target.id,
                    targetName: target.name,
                    targetUrl: target.url,
                },
                {
                    jobId,
                    removeOnComplete: { age: 60 * 60 * 2 },
                }
            );

            console.log(`  + Enqueued target: "${target.name}"`);
        }
    }

    console.log('✔ [KeywordScrape] Auto-scrape producer finished enqueueing jobs.');
    return { keywords: activeKeywords.length, targets: activeTargets.length };
}
