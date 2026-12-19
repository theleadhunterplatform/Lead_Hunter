import prisma from '../lib/prisma';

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

async function callOpenRouter(prompt: string, system: string): Promise<string> {
    const apiKey = process.env.OPEN_ROUTER_API || process.env.OPENROUTER_API_KEY || '';
    if (!apiKey) {
        throw new Error('OPEN_ROUTER_API is not configured');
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
        const raw = await callOpenRouter(
            `Analyze this client lead post and return strict JSON with keys "headline" (max 8 words), "project" (1 sentence), "wants" (1 sentence).\n\nPost:\n${content.slice(0, 2000)}`,
            'You extract concise buyer requirements as strict JSON only.'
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
    step: number;
    leadHeadline: string;
    leadContent: string;
    recipientName?: string | null;
    senderName?: string | null;
    senderSignature?: string | null;
    styleProfile?: string | null;
}): Promise<{ subject: string; body: string }> {
    const instruction = STEP_INSTRUCTIONS[params.step] || STEP_INSTRUCTIONS[3];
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
        styleNote,
        `\nReturn strict JSON with keys "subject" (short, natural, lowercase-friendly) and "body" (plain text only, no markdown).`,
    ]
        .filter(Boolean)
        .join('\n');

    try {
        const raw = await callOpenRouter(
            prompt,
            'You are a top B2B outbound copywriter writing short, high-reply plain-text emails. Return strict JSON only.'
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
    } catch {
        const greeting = params.recipientName ? `Hi ${params.recipientName.split(' ')[0]},` : 'Hi,';
        const sig = params.senderSignature?.trim() || params.senderName?.trim() || '';
        return {
            subject: `quick question about ${params.leadHeadline}`,
            body: `${greeting}\n\nSaw your post about "${params.leadHeadline}". Still looking for someone to help with this?\n\nHappy to share a couple of quick ideas if it's still open.${sig ? `\n\n${sig}` : ''}`,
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
        const profile = await callOpenRouter(
            `Summarize this sender's writing style in 4-5 short bullet points (tone, length, phrasing, greetings, sign-off) so future emails sound exactly like them:\n\n${sampleText}`,
            'You analyze writing tone concisely.'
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
