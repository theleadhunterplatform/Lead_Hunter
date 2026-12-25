import cron from 'node-cron';
import { isKeepAliveEnabled } from '../utils/automation-settings.utils';
import { isKeepAliveConfigured, KEEP_ALIVE_INTERVAL, pingKeepAliveUrls } from '../services/keep-alive.service';
import prisma from '../lib/prisma';

const lastAlertSentAt: Record<string, number> = {};
const ALERT_COOLDOWN_MS = 60 * 60 * 1000;

async function alertAdminTelegram(serviceName: string, reason: string) {
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    const chatId = process.env.TELEGRAM_ADMIN_CHAT_ID;
    if (!botToken || !chatId) return;

    const now = Date.now();
    if (lastAlertSentAt[serviceName] && now - lastAlertSentAt[serviceName] < ALERT_COOLDOWN_MS) {
        return;
    }
    lastAlertSentAt[serviceName] = now;

    try {
        await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_id: chatId,
                text: `🚨 [Watchdog] ${serviceName} is DOWN\nReason: ${reason}`,
            }),
            signal: AbortSignal.timeout(5000),
        });
    } catch {
        // Ignore alert send errors
    }
}

async function checkLocalServicesHealth() {
    const aiBase = (process.env.AI_SERVICE_URL || 'http://127.0.0.1:8000').replace(/\/+$/, '');
    const ollamaBase = (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');

    const targets = [
        { name: 'AI Service (:8000)', url: `${aiBase}/health` },
        { name: 'Ollama (:11434)', url: `${ollamaBase}/api/tags` },
    ];

    for (const target of targets) {
        try {
            const res = await fetch(target.url, { signal: AbortSignal.timeout(5000) });
            if (!res.ok) {
                const msg = `HTTP ${res.status}`;
                console.error(`❌ [Watchdog] ${target.name} unhealthy: ${msg}`);
                await alertAdminTelegram(target.name, msg);
            }
        } catch (err: any) {
            const msg = err?.message || 'unreachable';
            console.error(`❌ [Watchdog] ${target.name} unreachable: ${msg}`);
            await alertAdminTelegram(target.name, msg);
        }
    }
}

/** Ping Render URLs every 10 min so free-tier services don't idle-sleep. */
export const initKeepAliveCron = () => {
    if (!isKeepAliveConfigured()) {
        console.log('ℹ Keep-alive cron skipped — set FRONTEND_URL, AI_SERVICE_URL, or KEEP_ALIVE_URLS.');
        return;
    }

    cron.schedule(KEEP_ALIVE_INTERVAL, async () => {
        if (!(await isKeepAliveEnabled())) return;

        console.log('--- [KeepAlive] Pinging services ---');
        try {
            await pingKeepAliveUrls();
        } catch (error: any) {
            console.error('❌ [KeepAlive] Ping failed:', error.message);
        }

        // Ping Supabase DB to prevent free-tier auto-pause
        try {
            await prisma.$queryRaw`SELECT 1`;
        } catch (dbErr: any) {
            console.error('❌ [KeepAlive] DB ping failed:', dbErr.message);
        }

        // Check local AI (:8000) & Ollama (:11434) health
        await checkLocalServicesHealth();
    });

    console.log(`✔ Keep-alive cron initialized: every 10 min`);
};
