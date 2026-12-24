import { Router, Request, Response } from 'express';
import { protect } from '../middleware/auth';
import prisma from '../lib/prisma';
import {
    buildGmailAuthUrl,
    disconnectGmail,
    exchangeGmailCodeAndSave,
    isGmailOAuthConfigured,
    parseGmailOAuthState,
} from '../services/autopilot-gmail.service';
import {
    approveOutreachMessage,
    enrollLeadForAutopilot,
    getOrCreateAutopilotConfig,
    pollAutopilotReplies,
    processDueAutopilotMessages,
    regenerateOutreachMessage,
    runAutopilotSweep,
    sendAutopilotEodReports,
    skipOutreachLead,
} from '../services/autopilot.service';

const router = Router();

function resolveUserId(req: Request): string {
    const authUser = (req as any).user;
    const headerUser = req.headers['x-autopilot-user-id'];
    if (typeof headerUser === 'string' && headerUser.trim()) {
        return headerUser.trim();
    }
    return String(authUser?.id || authUser?._id || '');
}

// Public Google OAuth callback (authenticated by signed state userId)
router.get('/gmail/callback', async (req: Request, res: Response) => {
    const frontendUrl = (process.env.FRONTEND_URL || 'https://www.theleadhunterclub.com').replace(/\/+$/, '');
    const code = String(req.query.code || '');
    const state = String(req.query.state || '');
    const errParam = String(req.query.error || '');

    if (errParam) {
        return res.redirect(`${frontendUrl}/autopilot?gmail=error&reason=${encodeURIComponent(errParam)}`);
    }
    const parsed = parseGmailOAuthState(state);
    if (!code || !parsed?.userId) {
        return res.redirect(`${frontendUrl}/autopilot?gmail=error&reason=invalid_state`);
    }

    try {
        const { email } = await exchangeGmailCodeAndSave(code, parsed.userId);
        return res.redirect(`${frontendUrl}/autopilot?gmail=connected&email=${encodeURIComponent(email)}`);
    } catch (err: any) {
        return res.redirect(`${frontendUrl}/autopilot?gmail=error&reason=${encodeURIComponent(String(err.message || 'failed').slice(0, 120))}`);
    }
});

// Public Gmail Pub/Sub Push Webhook (zero polling!)
router.post('/gmail/webhook', async (req: Request, res: Response) => {
    try {
        const msgData = req.body?.message?.data;
        if (typeof msgData === 'string' && msgData.length > 0) {
            const decoded = JSON.parse(Buffer.from(msgData, 'base64').toString('utf8')) as {
                emailAddress?: string;
                historyId?: string | number;
            };
            const email = decoded?.emailAddress?.trim().toLowerCase();
            if (email) {
                const conn = await prisma.outreachConnection.findFirst({
                    where: { email: { equals: email, mode: 'insensitive' }, status: 'active' },
                });
                if (conn) {
                    await prisma.outreachConnection.update({
                        where: { userId: conn.userId },
                        data: {
                            lastHistoryId: decoded.historyId != null ? String(decoded.historyId) : conn.lastHistoryId,
                            lastPolledAt: new Date(),
                        },
                    });
                    // Check replies immediately for this user only
                    pollAutopilotReplies(conn.userId).catch((err) => {
                        console.error('❌ [Autopilot] Pub/Sub reply check failed:', err.message);
                    });
                }
            }
        }
    } catch (err: any) {
        console.error('❌ [Autopilot] Gmail webhook parse error:', err.message);
    }
    // Always ACK 200 so Pub/Sub does not retry infinitely
    return res.status(200).json({ ok: true });
});

// Protected routes (JWT or system proxy token + x-autopilot-user-id)
router.use(protect);

router.get('/config', async (req: Request, res: Response) => {
    try {
        const userId = resolveUserId(req);
        if (!userId) return res.status(400).json({ success: false, error: 'Missing userId' });

        const [config, gmailConn] = await Promise.all([
            getOrCreateAutopilotConfig(userId),
            prisma.outreachConnection.findUnique({
                where: { userId },
                select: { email: true, status: true, lastError: true, lastPolledAt: true, updatedAt: true },
            }),
        ]);

        return res.json({
            success: true,
            data: {
                config,
                gmail: gmailConn || null,
                oauthConfigured: isGmailOAuthConfigured(),
            },
        });
    } catch (err: any) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

router.patch('/config', async (req: Request, res: Response) => {
    try {
        const userId = resolveUserId(req);
        if (!userId) return res.status(400).json({ success: false, error: 'Missing userId' });

        const b = req.body || {};
        const data: Record<string, any> = {};
        if (typeof b.enabled === 'boolean') data.enabled = b.enabled;
        if (typeof b.paused === 'boolean') data.paused = b.paused;
        if (b.mode === 'approval' || b.mode === 'auto') data.mode = b.mode;
        if (typeof b.nicheLabel === 'string') data.nicheLabel = b.nicheLabel.trim().slice(0, 100);
        if (Array.isArray(b.includeKeywords)) data.includeKeywords = b.includeKeywords.map((x: any) => String(x).trim()).filter(Boolean).slice(0, 40);
        if (Array.isArray(b.excludeKeywords)) data.excludeKeywords = b.excludeKeywords.map((x: any) => String(x).trim()).filter(Boolean).slice(0, 40);
        if (Number.isFinite(Number(b.dailyEmailCap))) data.dailyEmailCap = Math.min(100, Math.max(1, Math.round(Number(b.dailyEmailCap))));
        if (Number.isFinite(Number(b.dailyWhatsappCap))) data.dailyWhatsappCap = Math.min(50, Math.max(1, Math.round(Number(b.dailyWhatsappCap))));
        if (Number.isFinite(Number(b.spacingMinutes))) data.spacingMinutes = Math.min(120, Math.max(5, Math.round(Number(b.spacingMinutes))));
        if (Number.isFinite(Number(b.quietStartHourIst))) data.quietStartHourIst = Math.min(23, Math.max(0, Math.round(Number(b.quietStartHourIst))));
        if (Number.isFinite(Number(b.quietEndHourIst))) data.quietEndHourIst = Math.min(23, Math.max(0, Math.round(Number(b.quietEndHourIst))));
        if (typeof b.telegramChatId === 'string') data.telegramChatId = b.telegramChatId.trim() || null;
        if (typeof b.senderName === 'string') data.senderName = b.senderName.trim().slice(0, 100);
        if (typeof b.senderSignature === 'string') data.senderSignature = b.senderSignature.trim().slice(0, 500);

        const config = await prisma.outreachConfig.upsert({
            where: { userId },
            create: { userId, ...data },
            update: data,
        });

        return res.json({ success: true, data: config });
    } catch (err: any) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

router.get('/gmail/connect', async (req: Request, res: Response) => {
    try {
        const userId = resolveUserId(req);
        if (!userId) return res.status(400).json({ success: false, error: 'Missing userId' });
        if (!isGmailOAuthConfigured()) {
            return res.status(503).json({
                success: false,
                error: 'Google OAuth is not configured yet. Set GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET on backend.',
            });
        }
        const url = buildGmailAuthUrl(userId);
        return res.json({ success: true, data: { url } });
    } catch (err: any) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

router.post('/gmail/disconnect', async (req: Request, res: Response) => {
    try {
        const userId = resolveUserId(req);
        if (!userId) return res.status(400).json({ success: false, error: 'Missing userId' });
        await disconnectGmail(userId);
        return res.json({ success: true });
    } catch (err: any) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

router.get('/leads', async (req: Request, res: Response) => {
    try {
        const userId = resolveUserId(req);
        if (!userId) return res.status(400).json({ success: false, error: 'Missing userId' });
        const status = typeof req.query.status === 'string' && req.query.status !== 'all' ? req.query.status : undefined;

        const leads = await prisma.outreachLead.findMany({
            where: { userId, ...(status ? { status } : {}) },
            include: {
                messages: {
                    orderBy: [{ step: 'desc' }, { createdAt: 'desc' }],
                    take: 5,
                },
            },
            orderBy: { updatedAt: 'desc' },
            take: 100,
        });

        const counts = await prisma.outreachLead.groupBy({
            by: ['status'],
            where: { userId },
            _count: { _all: true },
        });
        const stats: Record<string, number> = {};
        for (const c of counts) stats[c.status] = c._count._all;

        return res.json({ success: true, data: { leads, stats } });
    } catch (err: any) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

router.post('/messages/:messageId/regenerate', async (req: Request, res: Response) => {
    try {
        const userId = resolveUserId(req);
        if (!userId) return res.status(400).json({ success: false, error: 'Missing userId' });
        const updated = await regenerateOutreachMessage(userId, String(req.params.messageId));
        return res.json({ success: true, data: updated });
    } catch (err: any) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

router.post('/messages/:messageId/approve', async (req: Request, res: Response) => {
    try {
        const userId = resolveUserId(req);
        if (!userId) return res.status(400).json({ success: false, error: 'Missing userId' });
        const { editedBody, editedSubject, sendNow } = req.body || {};
        const result = await approveOutreachMessage({
            userId,
            messageId: String(req.params.messageId),
            editedBody,
            editedSubject,
            sendNow: Boolean(sendNow),
        });
        return res.json({ success: true, data: result });
    } catch (err: any) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

router.post('/enroll', async (req: Request, res: Response) => {
    try {
        const userId = resolveUserId(req);
        if (!userId) return res.status(400).json({ success: false, error: 'Missing userId' });
        const { leadPostId, recipientEmail, recipientPhone, recipientName, title, content } = req.body || {};
        if (!leadPostId || typeof leadPostId !== 'string') {
            return res.status(400).json({ success: false, error: 'leadPostId is required' });
        }
        const result = await enrollLeadForAutopilot({
            userId,
            leadPostId: leadPostId.trim(),
            recipientEmail,
            recipientPhone,
            recipientName,
            title,
            content,
        });
        return res.json({ success: true, data: result });
    } catch (err: any) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

router.post('/leads/:leadId/skip', async (req: Request, res: Response) => {
    try {
        const userId = resolveUserId(req);
        if (!userId) return res.status(400).json({ success: false, error: 'Missing userId' });
        const result = await skipOutreachLead(userId, String(req.params.leadId));
        return res.json({ success: true, data: result });
    } catch (err: any) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

router.post('/sweep', async (_req: Request, res: Response) => {
    try {
        const result = await runAutopilotSweep();
        return res.json({ success: true, data: result });
    } catch (err: any) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

router.post('/send-due', async (_req: Request, res: Response) => {
    try {
        const result = await processDueAutopilotMessages();
        return res.json({ success: true, data: result });
    } catch (err: any) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

router.post('/poll-replies', async (_req: Request, res: Response) => {
    try {
        const result = await pollAutopilotReplies();
        return res.json({ success: true, data: result });
    } catch (err: any) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

router.post('/eod', async (_req: Request, res: Response) => {
    try {
        const result = await sendAutopilotEodReports();
        return res.json({ success: true, data: result });
    } catch (err: any) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

export default router;
