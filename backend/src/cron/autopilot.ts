import cron from 'node-cron';
import {
    pollAutopilotReplies,
    processDueAutopilotMessages,
    runAutopilotSweep,
    sendAutopilotEodReports,
} from '../services/autopilot.service';

/**
 * Outreach Autopilot background schedules:
 * - Every 10 min: sweep lead_posts for new relevant niche matches and draft Step 0
 * - Every 1 min: send due queued messages respecting quiet hours, daily caps & spacing
 * - Every 10 min: poll active Gmail threads for replies (skips quiet hours & threads > 7 days old)
 * - Daily 11:00 PM IST: send EOD summary report via Telegram
 */
export const initAutopilotCron = () => {
    cron.schedule('*/10 * * * *', async () => {
        try {
            const res = await runAutopilotSweep();
            if (res.leadsAdded > 0) {
                console.log(`✔ [Autopilot] Sweep added ${res.leadsAdded} lead(s) across ${res.configsChecked} config(s)`);
            }
        } catch (err: any) {
            console.error('❌ [Autopilot] Sweep failed:', err.message);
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

    cron.schedule('0 23 * * *', async () => {
        try {
            const res = await sendAutopilotEodReports();
            console.log(`📊 [Autopilot] Sent ${res.sent} EOD report(s)`);
        } catch (err: any) {
            console.error('❌ [Autopilot] EOD report failed:', err.message);
        }
    }, { timezone: 'Asia/Kolkata' });

    console.log('✔ Outreach Autopilot crons initialized (sweep 10m, send 1m, replies 10m, EOD 23:00 IST)');
};
