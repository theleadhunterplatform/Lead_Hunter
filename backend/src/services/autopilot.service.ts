import prisma from '../lib/prisma';
import {
    analyzeLeadForOutreach,
    draftOutreachMessage,
    extractEmails,
    extractPhones,
    getNextStepDelayDays,
    maybeRefreshStyleProfile,
} from './autopilot-ai.service';
import { checkGmailThreadReply, sendThreadedGmail } from './autopilot-gmail.service';

const MAX_STEP = 6;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function getIstHour(date = new Date()): number {
    const ist = new Date(date.getTime() + IST_OFFSET_MS);
    return ist.getUTCHours();
}

function getStartOfIstDayUtc(date = new Date()): Date {
    const ist = new Date(date.getTime() + IST_OFFSET_MS);
    ist.setUTCHours(0, 0, 0, 0);
    return new Date(ist.getTime() - IST_OFFSET_MS);
}

export function isInQuietHours(quietStartHourIst: number, quietEndHourIst: number, now = new Date()): boolean {
    const hour = getIstHour(now);
    if (quietStartHourIst === quietEndHourIst) return false;
    if (quietStartHourIst > quietEndHourIst) {
        return hour >= quietStartHourIst || hour < quietEndHourIst;
    }
    return hour >= quietStartHourIst && hour < quietEndHourIst;
}

function getNextActiveWindowUtc(quietEndHourIst: number, now = new Date()): Date {
    const ist = new Date(now.getTime() + IST_OFFSET_MS);
    if (ist.getUTCHours() >= quietEndHourIst) {
        ist.setUTCDate(ist.getUTCDate() + 1);
    }
    ist.setUTCHours(quietEndHourIst, 5, 0, 0);
    return new Date(ist.getTime() - IST_OFFSET_MS);
}

async function sendTelegramAlert(chatId: string | null | undefined, html: string, replyMarkup?: Record<string, unknown>) {
    const botToken = process.env.TELEGRAM_BOT_TOKEN || '';
    if (!botToken || !chatId) return null;
    try {
        const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_id: chatId,
                text: html,
                parse_mode: 'HTML',
                reply_markup: replyMarkup,
                disable_web_page_preview: true,
            }),
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { result?: { message_id?: number } };
        return data?.result?.message_id ? String(data.result.message_id) : null;
    } catch {
        return null;
    }
}

export async function getOrCreateAutopilotConfig(userId: string) {
    return prisma.outreachConfig.upsert({
        where: { userId },
        create: { userId },
        update: {},
    });
}

export async function runAutopilotSweep(): Promise<{ configsChecked: number; leadsAdded: number }> {
    // Manual Saved-Leads mode: Outreach Autopilot ONLY targets leads the user
    // explicitly enrolls via the "Set Outreach" button on /saved.
    return { configsChecked: 0, leadsAdded: 0 };
}

export async function enrollLeadForAutopilot(params: {
    userId: string;
    leadPostId: string;
    recipientEmail?: string | null;
    recipientPhone?: string | null;
    recipientName?: string | null;
    title?: string | null;
    content?: string | null;
}): Promise<{ outreachLeadId: string; alreadyEnrolled?: boolean; status: string }> {
    const existing = await prisma.outreachLead.findUnique({
        where: { userId_leadPostId: { userId: params.userId, leadPostId: params.leadPostId } },
    });
    if (existing) {
        return { outreachLeadId: existing.id, alreadyEnrolled: true, status: existing.status };
    }

    const cfg = await getOrCreateAutopilotConfig(params.userId);
    const gmailConn = await prisma.outreachConnection.findUnique({ where: { userId: params.userId } });
    if (!gmailConn || gmailConn.status !== 'active') {
        throw new Error('Connect Gmail in /autopilot first.');
    }

    const post = await prisma.leadPost.findUnique({ where: { id: params.leadPostId } }).catch(() => null);
    const rawContent = String(post?.content || params.content || post?.title || params.title || '').trim();
    const rawTitle = String(post?.title || params.title || '').trim();
    const contactJson = (post?.contact_info || {}) as Record<string, any>;
    const authorJson = (post?.author || {}) as Record<string, any>;

    const inlineEmails = extractEmails(`${rawTitle}\n${rawContent}`);
    const inlinePhones = extractPhones(`${rawTitle}\n${rawContent}`);
    const recipientEmail = String(params.recipientEmail || contactJson.email || inlineEmails[0] || '').trim() || null;
    const recipientPhone = String(params.recipientPhone || contactJson.phone || inlinePhones[0] || '').trim() || null;
    const recipientName = String(params.recipientName || authorJson.name || '').trim() || null;

    if (!recipientEmail) {
        throw new Error('This saved lead has no email address to send outreach to.');
    }

    const analysis = await analyzeLeadForOutreach(rawContent || rawTitle);
    const draft = await draftOutreachMessage({
        userId: params.userId,
        step: 0,
        leadHeadline: analysis.headline,
        leadContent: rawContent || rawTitle,
        recipientName,
        senderName: cfg.senderName,
        senderSignature: cfg.senderSignature,
        styleProfile: cfg.styleProfile,
    });

    const autoQueue = cfg.mode === 'auto';
    const outreachLead = await prisma.outreachLead.create({
        data: {
            userId: params.userId,
            leadPostId: params.leadPostId,
            channel: recipientPhone ? 'both' : 'email',
            recipientEmail,
            recipientPhone,
            recipientName,
            headline: analysis.headline,
            projectSummary: analysis.project,
            wantsSummary: analysis.wants,
            currentStep: 0,
            subject: draft.subject,
            status: autoQueue ? 'queued' : 'pending_approval',
            nextSendAt: autoQueue ? new Date() : null,
        },
    });

    const message = await prisma.outreachMessage.create({
        data: {
            outreachLeadId: outreachLead.id,
            userId: params.userId,
            direction: 'outbound',
            channel: 'email',
            step: 0,
            subject: draft.subject,
            body: draft.body,
            aiOriginalBody: draft.body,
            status: autoQueue ? 'approved' : 'draft',
        },
    });

    if (!autoQueue && cfg.telegramChatId) {
        const tgMsgId = await sendTelegramAlert(
            cfg.telegramChatId,
            `<b>New Autopilot Draft (Step 0)</b>\n<b>Lead:</b> ${analysis.headline}\n<b>To:</b> ${recipientEmail}\n<b>Subject:</b> ${draft.subject}\n\n${draft.body.slice(0, 700)}`,
            {
                inline_keyboard: [
                    [
                        { text: '✅ Approve', callback_data: `ap_approve:${message.id}` },
                        { text: '⏭ Skip', callback_data: `ap_skip:${outreachLead.id}` },
                    ],
                ],
            }
        );
        if (tgMsgId) {
            await prisma.outreachMessage.update({
                where: { id: message.id },
                data: { telegramMessageId: tgMsgId },
            });
        }
    }

    return { outreachLeadId: outreachLead.id, status: outreachLead.status };
}

export async function regenerateOutreachMessage(userId: string, messageId: string) {
    const msg = await prisma.outreachMessage.findFirst({
        where: { id: messageId, userId },
        include: { outreachLead: true },
    });
    if (!msg) throw new Error('Message not found');
    if (msg.status === 'sent' || msg.direction !== 'outbound') {
        throw new Error('Only unsent outbound drafts can be regenerated');
    }

    const cfg = await getOrCreateAutopilotConfig(userId);
    const post = await prisma.leadPost.findUnique({
        where: { id: msg.outreachLead.leadPostId },
        select: { content: true, title: true },
    }).catch(() => null);

    const fresh = await draftOutreachMessage({
        userId,
        step: msg.step,
        leadHeadline: msg.outreachLead.headline || post?.title || 'your project',
        leadContent: post?.content || msg.outreachLead.projectSummary || '',
        recipientName: msg.outreachLead.recipientName,
        senderName: cfg.senderName,
        senderSignature: cfg.senderSignature,
        styleProfile: cfg.styleProfile,
    });

    const baseSubject = (msg.outreachLead.subject || fresh.subject || '').replace(/^(re:\s*)+/i, '').trim();
    const subject = msg.step > 0 ? `Re: ${baseSubject}` : baseSubject;

    const updated = await prisma.outreachMessage.update({
        where: { id: msg.id },
        data: {
            subject,
            body: fresh.body,
            aiOriginalBody: fresh.body,
            userEdited: false,
            status: 'draft',
        },
    });

    await prisma.outreachLead.update({
        where: { id: msg.outreachLeadId },
        data: { status: 'pending_approval', nextSendAt: null },
    });

    return updated;
}

export async function approveOutreachMessage(params: {
    userId: string;
    messageId: string;
    editedBody?: string;
    editedSubject?: string;
    sendNow?: boolean;
}) {
    const msg = await prisma.outreachMessage.findFirst({
        where: { id: params.messageId, userId: params.userId },
        include: { outreachLead: true },
    });
    if (!msg) throw new Error('Draft message not found');

    const wasEdited = Boolean(params.editedBody && params.editedBody.trim() !== msg.body.trim());
    const finalBody = params.editedBody?.trim() || msg.body;
    const finalSubject = params.editedSubject?.trim() || msg.subject || msg.outreachLead.subject || 'Quick question';

    await prisma.outreachMessage.update({
        where: { id: msg.id },
        data: {
            body: finalBody,
            subject: finalSubject,
            userEdited: wasEdited || msg.userEdited,
            status: 'approved',
        },
    });

    const delayDays = msg.step > 0 ? getNextStepDelayDays(msg.step - 1) : 0;
    const earliestFromLastSent =
        msg.step > 0 && msg.outreachLead.lastSentAt
            ? new Date(msg.outreachLead.lastSentAt.getTime() + delayDays * 24 * 60 * 60 * 1000)
            : new Date();
    const scheduledAt = params.sendNow
        ? new Date()
        : new Date(Math.max(Date.now(), earliestFromLastSent.getTime()));

    await prisma.outreachLead.update({
        where: { id: msg.outreachLeadId },
        data: {
            status: 'queued',
            subject: finalSubject,
            nextSendAt: scheduledAt,
        },
    });

    await prisma.outreachStyleExample.create({
        data: {
            userId: params.userId,
            step: msg.step,
            source: wasEdited ? 'edit' : 'approved',
            body: finalBody,
        },
    });
    await maybeRefreshStyleProfile(params.userId);

    if (params.sendNow) {
        return sendSingleOutreachLead(msg.outreachLeadId, true);
    }
    return { queued: true };
}

export async function skipOutreachLead(userId: string, outreachLeadId: string) {
    const lead = await prisma.outreachLead.findFirst({ where: { id: outreachLeadId, userId } });
    if (!lead) throw new Error('Outreach lead not found');
    await prisma.outreachLead.update({
        where: { id: lead.id },
        data: { status: 'skipped', nextSendAt: null },
    });
    await prisma.outreachMessage.updateMany({
        where: { outreachLeadId: lead.id, status: { in: ['draft', 'approved'] } },
        data: { status: 'skipped' },
    });
    return { skipped: true };
}

async function sendSingleOutreachLead(outreachLeadId: string, ignoreQuietHours = false) {
    const lead = await prisma.outreachLead.findUnique({
        where: { id: outreachLeadId },
        include: {
            messages: {
                where: { direction: 'outbound', status: 'approved' },
                orderBy: { step: 'desc' },
                take: 1,
            },
        },
    });
    if (!lead || !lead.recipientEmail || lead.status === 'replied' || lead.status === 'skipped') {
        return { sent: false, reason: 'ineligible' };
    }

    const cfg = await prisma.outreachConfig.findUnique({ where: { userId: lead.userId } });
    if (!cfg || !cfg.enabled || cfg.paused) return { sent: false, reason: 'paused' };

    if (!ignoreQuietHours && isInQuietHours(cfg.quietStartHourIst, cfg.quietEndHourIst)) {
        const nextWindow = getNextActiveWindowUtc(cfg.quietEndHourIst);
        await prisma.outreachLead.update({
            where: { id: lead.id },
            data: { nextSendAt: nextWindow },
        });
        return { sent: false, reason: 'quiet_hours', deferredTo: nextWindow };
    }

    const dayStart = getStartOfIstDayUtc();
    const sentToday = await prisma.outreachMessage.count({
        where: {
            userId: lead.userId,
            channel: 'email',
            direction: 'outbound',
            status: 'sent',
            sentAt: { gte: dayStart },
        },
    });
    if (!ignoreQuietHours && sentToday >= cfg.dailyEmailCap) {
        return { sent: false, reason: 'daily_cap' };
    }

    const msg = lead.messages[0];
    if (!msg) return { sent: false, reason: 'no_approved_message' };

    try {
        const sent = await sendThreadedGmail({
            userId: lead.userId,
            to: lead.recipientEmail,
            subject: msg.subject || lead.subject || 'Quick question',
            body: msg.body,
            threadId: lead.gmailThreadId,
            inReplyTo: lead.lastMessageId,
        });

        await prisma.outreachMessage.update({
            where: { id: msg.id },
            data: {
                status: 'sent',
                externalMessageId: sent.id,
                sentAt: new Date(),
                error: null,
            },
        });

        const nextStep = lead.currentStep + 1;
        if (nextStep > MAX_STEP) {
            await prisma.outreachLead.update({
                where: { id: lead.id },
                data: {
                    status: 'completed',
                    gmailThreadId: sent.threadId,
                    lastMessageId: sent.rfcMessageId,
                    lastSentAt: new Date(),
                    nextSendAt: null,
                },
            });
        } else {
            const delayDays = getNextStepDelayDays(lead.currentStep);
            const nextSendAt = new Date(Date.now() + delayDays * 24 * 60 * 60 * 1000);

            // Do NOT draft the follow-up immediately — it will be drafted 1 hour prior to nextSendAt.
            await prisma.outreachLead.update({
                where: { id: lead.id },
                data: {
                    status: 'active',
                    currentStep: nextStep,
                    gmailThreadId: sent.threadId,
                    lastMessageId: sent.rfcMessageId,
                    lastSentAt: new Date(),
                    nextSendAt,
                },
            });
        }

        return { sent: true, threadId: sent.threadId };
    } catch (err: any) {
        await prisma.outreachMessage.update({
            where: { id: msg.id },
            data: { status: 'failed', error: String(err.message || err).slice(0, 300) },
        });
        await prisma.outreachLead.update({
            where: { id: lead.id },
            data: { status: 'failed', nextSendAt: null },
        });
        return { sent: false, reason: 'send_error', error: err.message };
    }
}

export async function draftUpcomingAutopilotMessages(): Promise<{ checked: number; drafted: number }> {
    const oneHourAhead = new Date(Date.now() + 60 * 60 * 1000);
    const upcomingLeads = await prisma.outreachLead.findMany({
        where: {
            status: 'active',
            nextSendAt: { lte: oneHourAhead },
        },
        include: {
            messages: {
                where: { direction: 'outbound', status: { in: ['draft', 'approved'] } },
            },
        },
        take: 25,
    });

    let drafted = 0;
    for (const lead of upcomingLeads) {
        const alreadyHasCurrent = lead.messages.some((m) => m.step === lead.currentStep);
        if (alreadyHasCurrent) continue;

        const cfg = await prisma.outreachConfig.findUnique({ where: { userId: lead.userId } });
        if (!cfg || !cfg.enabled || cfg.paused) continue;

        const post = await prisma.leadPost.findUnique({
            where: { id: lead.leadPostId },
            select: { content: true, title: true },
        }).catch(() => null);

        const nextDraft = await draftOutreachMessage({
            userId: lead.userId,
            step: lead.currentStep,
            leadHeadline: lead.headline || post?.title || 'your project',
            leadContent: post?.content || '',
            recipientName: lead.recipientName,
            senderName: cfg.senderName,
            senderSignature: cfg.senderSignature,
            styleProfile: cfg.styleProfile,
        });

        const baseSubject = (lead.subject || nextDraft.subject || '').replace(/^(re:\s*)+/i, '').trim();
        const subject = lead.currentStep > 0 ? `Re: ${baseSubject}` : baseSubject;
        const autoQueue = cfg.mode === 'auto';

        const message = await prisma.outreachMessage.create({
            data: {
                outreachLeadId: lead.id,
                userId: lead.userId,
                direction: 'outbound',
                channel: 'email',
                step: lead.currentStep,
                subject,
                body: nextDraft.body,
                aiOriginalBody: nextDraft.body,
                status: autoQueue ? 'approved' : 'draft',
            },
        });

        if (!autoQueue) {
            await prisma.outreachLead.update({
                where: { id: lead.id },
                data: { status: 'pending_approval' },
            });
            if (cfg.telegramChatId) {
                const tgMsgId = await sendTelegramAlert(
                    cfg.telegramChatId,
                    `<b>Follow-up Ready (Step ${lead.currentStep})</b>\n<b>Lead:</b> ${lead.headline || lead.recipientEmail}\n<b>To:</b> ${lead.recipientEmail}\n<b>Subject:</b> ${subject}\n\n${nextDraft.body.slice(0, 700)}`,
                    {
                        inline_keyboard: [
                            [
                                { text: '✅ Approve', callback_data: `ap_approve:${message.id}` },
                                { text: '⏭ Skip', callback_data: `ap_skip:${lead.id}` },
                            ],
                        ],
                    }
                );
                if (tgMsgId) {
                    await prisma.outreachMessage.update({
                        where: { id: message.id },
                        data: { telegramMessageId: tgMsgId },
                    });
                }
            }
        }
        drafted++;
    }

    return { checked: upcomingLeads.length, drafted };
}

export async function processDueAutopilotMessages(): Promise<{ checked: number; sent: number }> {
    const dueLeads = await prisma.outreachLead.findMany({
        where: {
            status: { in: ['queued', 'active'] },
            nextSendAt: { lte: new Date() },
        },
        orderBy: { nextSendAt: 'asc' },
        take: 25,
    });

    let sent = 0;
    const sentUsers = new Set<string>();

    for (const lead of dueLeads) {
        // Respect spacing per user: at most 1 send per cycle if within spacingMinutes
        if (sentUsers.has(lead.userId)) continue;
        const cfg = await prisma.outreachConfig.findUnique({ where: { userId: lead.userId } });
        if (!cfg || !cfg.enabled || cfg.paused) continue;

        const lastSent = await prisma.outreachMessage.findFirst({
            where: { userId: lead.userId, status: 'sent', direction: 'outbound' },
            orderBy: { sentAt: 'desc' },
            select: { sentAt: true },
        });
        if (lastSent?.sentAt) {
            const minGapMs = (cfg.spacingMinutes || 22) * 60 * 1000;
            if (Date.now() - lastSent.sentAt.getTime() < minGapMs) continue;
        }

        const result = await sendSingleOutreachLead(lead.id, false);
        if (result.sent) {
            sent++;
            sentUsers.add(lead.userId);
        }
    }

    return { checked: dueLeads.length, sent };
}

export async function pollAutopilotReplies(onlyUserId?: string): Promise<{ checked: number; replies: number }> {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const activeLeads = await prisma.outreachLead.findMany({
        where: {
            ...(onlyUserId ? { userId: onlyUserId } : {}),
            gmailThreadId: { not: null },
            status: { in: ['active', 'pending_approval', 'queued'] },
            lastSentAt: { gte: sevenDaysAgo },
        },
        take: 50,
    });

    let replies = 0;
    for (const lead of activeLeads) {
        if (!lead.gmailThreadId) continue;
        const cfg = await prisma.outreachConfig.findUnique({ where: { userId: lead.userId } });
        if (!cfg || (!onlyUserId && isInQuietHours(cfg.quietStartHourIst, cfg.quietEndHourIst))) continue;

        const conn = await prisma.outreachConnection.findUnique({ where: { userId: lead.userId } });
        if (!conn || conn.status !== 'active') continue;

        try {
            const check = await checkGmailThreadReply({
                userId: lead.userId,
                threadId: lead.gmailThreadId,
                senderEmail: conn.email,
            });
            if (!check.replied) continue;

            await prisma.outreachLead.update({
                where: { id: lead.id },
                data: {
                    status: 'replied',
                    repliedAt: new Date(),
                    replySnippet: check.snippet || '',
                    nextSendAt: null,
                },
            });
            await prisma.outreachMessage.updateMany({
                where: { outreachLeadId: lead.id, status: { in: ['draft', 'approved'] } },
                data: { status: 'skipped' },
            });
            await prisma.outreachMessage.create({
                data: {
                    outreachLeadId: lead.id,
                    userId: lead.userId,
                    direction: 'inbound',
                    channel: 'email',
                    step: lead.currentStep,
                    body: check.snippet || '(Reply received)',
                    status: 'received',
                    externalMessageId: check.messageId || null,
                    sentAt: new Date(),
                },
            });

            if (cfg.telegramChatId) {
                await sendTelegramAlert(
                    cfg.telegramChatId,
                    `🎉 <b>Reply Received!</b>\n<b>Lead:</b> ${lead.headline || lead.recipientEmail}\n<b>From:</b> ${lead.recipientEmail}\n<b>Step:</b> ${lead.currentStep}\n\n"${check.snippet || ''}"\n\n<i>Follow-ups stopped automatically.</i>`
                );
            }
            replies++;
        } catch {
            // Continue checking other threads
        }
    }

    return { checked: activeLeads.length, replies };
}

export async function sendAutopilotEodReports(): Promise<{ sent: number }> {
    const configs = await prisma.outreachConfig.findMany({
        where: { enabled: true, telegramChatId: { not: null } },
    });
    const dayStart = getStartOfIstDayUtc();
    let sent = 0;

    for (const cfg of configs) {
        const [sentToday, repliesToday, pendingCount] = await Promise.all([
            prisma.outreachMessage.count({
                where: { userId: cfg.userId, direction: 'outbound', status: 'sent', sentAt: { gte: dayStart } },
            }),
            prisma.outreachLead.count({
                where: { userId: cfg.userId, status: 'replied', repliedAt: { gte: dayStart } },
            }),
            prisma.outreachLead.count({
                where: { userId: cfg.userId, status: 'pending_approval' },
            }),
        ]);

        const byStep = await prisma.outreachLead.groupBy({
            by: ['currentStep'],
            where: { userId: cfg.userId, status: 'replied' },
            _count: { _all: true },
        });
        const stepLines = byStep
            .sort((a, b) => a.currentStep - b.currentStep)
            .map((s) => `• Step ${s.currentStep}: ${s._count._all} replies`)
            .join('\n');

        const text = [
            `📊 <b>Autopilot EOD Report</b>`,
            `• Sent today: <b>${sentToday}</b>`,
            `• Replies today: <b>${repliesToday}</b>`,
            `• Waiting approval: <b>${pendingCount}</b>`,
            stepLines ? `\n<b>Replies by Step:</b>\n${stepLines}` : '',
        ]
            .filter(Boolean)
            .join('\n');

        const ok = await sendTelegramAlert(cfg.telegramChatId, text);
        if (ok) sent++;
    }

    return { sent };
}
