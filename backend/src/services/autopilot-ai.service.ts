import prisma from '../lib/prisma';
import { chatWithOllama, getUserPastEmailContext, retrievePlaybookChunks } from './playbook-ai.service';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

const STEP_INSTRUCTIONS: Record<number, string> = {
    0: 'Initial opener: lead with a sharp buyer pain-point observation and end with one simple curiosity question. Max 3-4 short sentences.',
    1: 'Follow-up 1 (+24h): share one brief, concrete insight about their project/UX/approach. No hard pitch.',
    2: 'Follow-up 2 (+2d): light, human, slightly witty icebreaker to bring the thread back to the top. Very short (2 sentences).',
    3: 'Follow-up 3 (+3-5d): direct, polite "still open?" check-in.',
    4: 'Follow-up 4 (+3-5d): focused mini-proposal angle showing the first 2 steps you would take.',
    5: 'Follow-up 5 (+7d): fresh angle or quick observation relevant to their business.',
    6: 'Follow-up 6 (+7d): final graceful close — "why now / where things stand" with zero pressure.',
};

const STEP_DELAY_DAYS: Record<number, number> = {
    0: 1,
    1: 2,
    2: 4,
    3: 4,
    4: 7,
    5: 7,
    6: 0,
};

export function getNextStepDelayDays(step: number): number {
    return STEP_DELAY_DAYS[step] ?? 4;
}

export function extractEmails(text: string): string[] {
    const matches = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
    const unique = new Set(matches.map((e) => e.toLowerCase()));
    return [...unique];
}

export function extractPhones(text: string): string[] {
    const matches = text.match(/(?:\+?\d[\d\s\-().]{8,}\d)/g) || [];
    const normalized: string[] = [];
    for (const raw of matches) {
        const digits = raw.replace(/\D/g, '');
        if (digits.length === 10) {
            normalized.push(`+91${digits}`);
        } else if (digits.length >= 11 && digits.length <= 15) {
            normalized.push(`+${digits}`);
        }
    }
    return [...new Set(normalized)];
}

export function matchesUserNiche(text: string, includeKeywords: string[], excludeKeywords: string[]): boolean {
    const hay = text.toLowerCase();
    for (const ex of excludeKeywords) {
        const k = ex.trim().toLowerCase();
        if (k && hay.includes(k)) return false;
    }
    if (includeKeywords.length === 0) return true;
    return includeKeywords.some((inc) => {
        const k = inc.trim().toLowerCase();
        return k && hay.includes(k);
    });
}

async function callLLM(prompt: string, system: string, jsonMode = true): Promise<string> {
    // 1. Try local Playbook AI (Ollama) first ($0 API cost)
    try {
        return await chatWithOllama(prompt, system, jsonMode);
    } catch (ollamaErr: any) {
        console.warn(`⚠️ [PlaybookAI] Ollama unavailable (${ollamaErr?.message || ollamaErr}), falling back to OpenRouter.`);
    }

    // 2. Fallback to OpenRouter if configured
    const apiKey = process.env.OPEN_ROUTER_API || process.env.OPENROUTER_API_KEY || '';
    if (!apiKey) {
        throw new Error('Both Ollama and OPEN_ROUTER_API are unavailable');
    }
    const model = process.env.AUTOPILOT_AI_MODEL || process.env.OPEN_ROUTER_INTEL_MODEL || 'google/gemini-2.0-flash-001';
    const res = await fetch(OPENROUTER_URL, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            model,
            messages: [
                { role: 'system', content: system },
                { role: 'user', content: prompt },
            ],
            temperature: 0.65,
        }),
    });
    if (!res.ok) {
        const err = await res.text();
        throw new Error(`OpenRouter failed (${res.status}): ${err.slice(0, 200)}`);
    }
    const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
    };
    return (data.choices?.[0]?.message?.content || '').trim();
}

export async function analyzeLeadForOutreach(content: string): Promise<{
    headline: string;
    project: string;
    wants: string;
}> {
    try {
        const raw = await callLLM(
            `Analyze this client lead post and return strict JSON with keys "headline" (max 8 words), "project" (1 sentence), "wants" (1 sentence).\n\nPost:\n${content.slice(0, 2000)}`,
            'You extract concise buyer requirements as strict JSON only.',
            true
        );
        const jsonStr = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
        const parsed = JSON.parse(jsonStr);
        return {
            headline: String(parsed.headline || 'Project inquiry').slice(0, 120),
            project: String(parsed.project || '').slice(0, 400),
            wants: String(parsed.wants || '').slice(0, 400),
        };
    } catch {
        return {
            headline: content.slice(0, 70).replace(/\s+/g, ' ').trim() || 'Project inquiry',
            project: content.slice(0, 200).replace(/\s+/g, ' ').trim(),
            wants: '',
        };
    }
}

export async function draftOutreachMessage(params: {
    userId?: string | null;
    step: number;
    leadHeadline: string;
    leadContent: string;
    recipientName?: string | null;
    senderName?: string | null;
    senderSignature?: string | null;
    styleProfile?: string | null;
}): Promise<{ subject: string; body: string }> {
    const instruction = STEP_INSTRUCTIONS[params.step] || STEP_INSTRUCTIONS[3];
    const [ragChunks, pastEmails] = await Promise.all([
        retrievePlaybookChunks(`Step ${params.step}: ${instruction}\nLead: ${params.leadHeadline}`, 3),
        getUserPastEmailContext(params.userId),
    ]);

    const playbookNote =
        ragChunks.length > 0
            ? `\n\nApply these exact sales playbook principles:\n${ragChunks.map((c) => `- [${c.source}] ${c.text}`).join('\n')}`
            : '';

    const pastNote = pastEmails
        ? `\n\nLearn from the sender's past sent & replied emails:\n${pastEmails}`
        : '';

    const styleNote = params.styleProfile
        ? `\n\nMatch the sender's personal writing style:\n${params.styleProfile}`
        : '\n\nTone: warm, concise, plain-text human email. No fluff, no buzzwords, no "I hope this email finds you well".';

    const prompt = [
        `Write Step ${params.step} outreach email for this lead.`,
        `Goal: ${instruction}`,
        params.recipientName ? `Recipient name: ${params.recipientName}` : '',
        params.senderName ? `Sender name: ${params.senderName}` : '',
        `Lead headline: ${params.leadHeadline}`,
        `Lead post:\n${params.leadContent.slice(0, 1800)}`,
        playbookNote,
        pastNote,
        styleNote,
        `\nReturn strict JSON with keys "subject" (short, natural, no emojis) and "body" (plain text only, no markdown).`,
    ]
        .filter(Boolean)
        .join('\n');

    try {
        const raw = await callLLM(
            prompt,
            'You are Playbook AI, a top B2B outbound copywriter writing short, high-reply plain-text emails. Return strict JSON only.',
            true
        );
        const jsonStr = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
        const parsed = JSON.parse(jsonStr);
        let body = String(parsed.body || '').trim();
        if (params.senderSignature && !body.includes(params.senderSignature.trim())) {
            body = `${body}\n\n${params.senderSignature.trim()}`;
        }
        return {
            subject: String(parsed.subject || `quick question about ${params.leadHeadline}`).slice(0, 120),
            body,
        };
    } catch (err: any) {
        console.warn(`⚠️ [AutopilotAI] OpenRouter draft fallback for step ${params.step}:`, err?.message || err);
        const firstName = params.recipientName?.trim().split(/\s+/)[0] || '';
        const greeting = firstName ? `Hi ${firstName},` : 'Hi,';
        const cleanHeadline = params.leadHeadline.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '').trim() || 'your project';
        const sig = params.senderSignature?.trim() || params.senderName?.trim() || '';
        const tail = sig ? `\n\n${sig}` : '';

        const fallbacks: Record<number, string> = {
            0: `${greeting}\n\nSaw your post about "${cleanHeadline}". Still looking for a partner to handle this?\n\nHappy to share a quick thought on how we'd approach it if it's still open.${tail}`,
            1: `${greeting}\n\nQuick follow-up on "${cleanHeadline}" — one thing that usually saves time here is locking scope and key milestones before design/dev kicks off.\n\nIf you're still comparing options, I can send over a 2-minute breakdown.${tail}`,
            2: `${greeting}\n\nBumping this briefly in case it got buried — still exploring help for "${cleanHeadline}", or have you already found someone?${tail}`,
            3: `${greeting}\n\nChecking in one more time on "${cleanHeadline}". Is this still on your radar for this month?${tail}`,
            4: `${greeting}\n\nIf helpful, I can put together a short 2-step plan + rough timeline for "${cleanHeadline}" — no call needed.\n\nLet me know if you want me to send it over.${tail}`,
            5: `${greeting}\n\nHope things are moving well! Just circling back on "${cleanHeadline}" in case priorities shifted and you're looking for support again.${tail}`,
            6: `${greeting}\n\nI'll stop nudging after this — if "${cleanHeadline}" comes back up later, feel free to reply here anytime.${tail}`,
        };

        return {
            subject: `quick question about ${cleanHeadline}`.slice(0, 120),
            body: fallbacks[params.step] || fallbacks[3],
        };
    }
}

export async function maybeRefreshStyleProfile(userId: string): Promise<string | null> {
    const examples = await prisma.outreachStyleExample.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 10,
    });
    if (examples.length < 3) return null;

    const sampleText = examples.map((e, i) => `Example ${i + 1} (${e.source}):\n${e.body}`).join('\n\n---\n\n');
    try {
        const profile = await callLLM(
            `Summarize this sender's writing style in 4-5 short bullet points (tone, length, phrasing, greetings, sign-off) so future emails sound exactly like them:\n\n${sampleText}`,
            'You analyze writing tone concisely.',
            false
        );
        if (profile) {
            await prisma.outreachConfig.updateMany({
                where: { userId },
                data: { styleProfile: profile, styleUpdatedAt: new Date() },
            });
            return profile;
        }
    } catch {
        return null;
    }
    return null;
}
