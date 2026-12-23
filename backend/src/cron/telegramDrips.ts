import cron from 'node-cron';

const FRONTEND_URL = (process.env.FRONTEND_URL || 'https://www.theleadhunterclub.com').replace(/\/+$/, '');
const CRON_SECRET = process.env.CRON_SECRET || '';

/**
 * Trigger the frontend subscription-check + Telegram drips endpoint every hour on the
 * backend 24/7 server so we are not limited by Vercel Hobby's once-per-day cron cap.
 */
export const initTelegramDripsCron = () => {
    cron.schedule('0 * * * *', async () => {
        const url = `${FRONTEND_URL}/api/cron/subscription-check`;
        try {
            const headers: Record<string, string> = {};
            if (CRON_SECRET) {
                headers['Authorization'] = `Bearer ${CRON_SECRET}`;
            }
            const res = await fetch(url, { method: 'GET', headers });
            const text = await res.text();
            if (!res.ok) {
                console.error(`❌ [TelegramDrips] HTTP ${res.status}: ${text.slice(0, 200)}`);
            } else {
                console.log(`✔ [TelegramDrips] Hourly run ok: ${text.slice(0, 200)}`);
            }
        } catch (err: any) {
            console.error('❌ [TelegramDrips] Failed:', err.message);
        }
    });

    // Staggered Telegram lead drop processor (every 2 minutes)
    cron.schedule('*/2 * * * *', async () => {
        const url = `${FRONTEND_URL}/api/cron/telegram-drops`;
        try {
            const headers: Record<string, string> = {};
            if (CRON_SECRET) {
                headers['Authorization'] = `Bearer ${CRON_SECRET}`;
            }
            const res = await fetch(url, { method: 'GET', headers });
            if (res.ok) {
                const json = (await res.json()) as { processed?: number; sent?: number };
                if ((json.processed || 0) > 0) {
                    console.log(`✔ [TelegramDrops] Processed ${json.processed} staggered lead drop(s), sent=${json.sent}`);
                }
            }
        } catch (err: any) {
            console.error('❌ [TelegramDrops] Failed:', err.message);
        }
    });

    console.log(`✔ Telegram drips cron initialized: hourly (0 * * * *) -> ${FRONTEND_URL}/api/cron/subscription-check | drops every 2m`);
};
