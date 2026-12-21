import cron from 'node-cron';
import {
    draftUpcomingAutopilotMessages,
    pollAutopilotReplies,
    processDueAutopilotMessages,
    runAutopilotSweep,
    sendAutopilotEodReports,
} from '../services/autopilot.service';
import { renewAllGmailWatches } from '../services/autopilot-gmail.service';

/**
 * Outreach Autopilot background schedules:
 * - Every 10 min: sweep lead_posts for new relevant niche matches and draft Step 0
 * - Every 1 min: send due queued messages respecting quiet hours, daily caps & spacing
 * - Replies: instant via Google Pub/Sub Push Webhook when GMAIL_PUBSUB_TOPIC is set
 *   (plus a daily 4:00 AM IST watch renewal; falls back to 10-min poll only if Pub/Sub unset)
 * - Daily 11:00 PM IST: send EOD summary report via Telegram
 */
export const initAutopilotCron = () => {
    const usingPubSub = Boolean(process.env.GMAIL_PUBSUB_TOPIC);

    cron.schedule('*/10 * * * *', async () => {
        try {
            const draftRes = await draftUpcomingAutopilotMessages();
            if (draftRes.drafted > 0) {
                console.log(`✍️ [Autopilot] Drafted ${draftRes.drafted} follow-up(s) due within 1 hour`);
            }
            const res = await runAutopilotSweep();
            if (res.leadsAdded > 0) {
                console.log(`✔ [Autopilot] Sweep added ${res.leadsAdded} lead(s) across ${res.configsChecked} config(s)`);
            }
        } catch (err: any) {
            console.error('❌ [Autopilot] Sweep/draft failed:', err.message);
        }
    });

    cron.schedule('* * * * *', async () => {
        try {
            const res = await processDueAutopilotMessages();
            if (res.sent > 0) {
                console.log(`✔ [Autopilot] Sent ${res.sent} email(s)`);
            }
        } catch (err: any) {
            console.error('❌ [Autopilot] Send cycle failed:', err.message);
        }
    });

    if (usingPubSub) {
        cron.schedule('0 4 * * *', async () => {
            try {
                const res = await renewAllGmailWatches();
                console.log(`✔ [Autopilot] Renewed ${res.renewed} Gmail watch(es) (failed: ${res.failed})`);
            } catch (err: any) {
                console.error('❌ [Autopilot] Gmail watch renewal failed:', err.message);
            }
        }, { timezone: 'Asia/Kolkata' });
    } else {
        cron.schedule('*/10 * * * *', async () => {
            try {
                const res = await pollAutopilotReplies();
                if (res.replies > 0) {
                    console.log(`🎉 [Autopilot] Detected ${res.replies} reply(s)`);
                }
            } catch (err: any) {
                console.error('❌ [Autopilot] Reply poll failed:', err.message);
            }
        });
    }

    cron.schedule('0 23 * * *', async () => {
        try {
            const res = await sendAutopilotEodReports();
            console.log(`📊 [Autopilot] Sent ${res.sent} EOD report(s)`);
        } catch (err: any) {
            console.error('❌ [Autopilot] EOD report failed:', err.message);
        }
    }, { timezone: 'Asia/Kolkata' });

    console.log(
        `✔ Outreach Autopilot crons initialized (sweep 10m, send 1m, replies: ${usingPubSub ? 'Pub/Sub push + 4am watch renewal' : '10m poll'}, EOD 23:00 IST)`
    );
};
