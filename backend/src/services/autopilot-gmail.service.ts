import prisma from '../lib/prisma';
import { encryptSettingValue, decryptSettingValue } from '../utils/settings-crypto.utils';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';

const GMAIL_SCOPES = [
    'https://www.googleapis.com/auth/gmail.send',
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/userinfo.email',
].join(' ');

function getOAuthConfig() {
    const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID || '';
    const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET || '';
    const backendUrl = (process.env.BACKEND_PUBLIC_URL || process.env.API_URL || 'http://localhost:5001').replace(/\/+$/, '');
    const redirectUri = process.env.GOOGLE_OAUTH_REDIRECT_URI || `${backendUrl}/api/autopilot/gmail/callback`;
    return { clientId, clientSecret, redirectUri };
}

export function isGmailOAuthConfigured(): boolean {
    const { clientId, clientSecret } = getOAuthConfig();
    return Boolean(clientId && clientSecret);
}

function encodeSecret(raw: string): string {
    return JSON.stringify(encryptSettingValue(raw));
}

function decodeSecret(stored: string | null | undefined): string | null {
    if (!stored) return null;
    try {
        const parsed = JSON.parse(stored);
        const dec = decryptSettingValue(parsed);
        return typeof dec === 'string' ? dec : null;
    } catch {
        return stored;
    }
}

export function buildGmailAuthUrl(userId: string): string {
    const { clientId, redirectUri } = getOAuthConfig();
    if (!clientId) {
        throw new Error('GOOGLE_OAUTH_CLIENT_ID is not configured on backend');
    }
    const state = Buffer.from(JSON.stringify({ userId, ts: Date.now() })).toString('base64url');
    const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: GMAIL_SCOPES,
        access_type: 'offline',
        prompt: 'consent',
        state,
    });
    return `${GOOGLE_AUTH_URL}?${params.toString()}`;
}

export function parseGmailOAuthState(state: string): { userId: string; ts: number } | null {
    try {
        const raw = Buffer.from(state, 'base64url').toString('utf8');
        const parsed = JSON.parse(raw);
        if (typeof parsed?.userId === 'string' && parsed.userId.length > 0) {
            return { userId: parsed.userId, ts: Number(parsed.ts || 0) };
        }
        return null;
    } catch {
        return null;
    }
}

export async function exchangeGmailCodeAndSave(code: string, userId: string): Promise<{ email: string }> {
    const { clientId, clientSecret, redirectUri } = getOAuthConfig();
    if (!clientId || !clientSecret) {
        throw new Error('Google OAuth credentials are not configured on backend');
    }

    const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            code,
            client_id: clientId,
            client_secret: clientSecret,
            redirect_uri: redirectUri,
            grant_type: 'authorization_code',
        }),
    });

    if (!tokenRes.ok) {
        const errText = await tokenRes.text();
        throw new Error(`Gmail token exchange failed: ${errText.slice(0, 200)}`);
    }

    const tokens = (await tokenRes.json()) as {
        access_token: string;
        refresh_token?: string;
        expires_in?: number;
    };

    if (!tokens.access_token) {
        throw new Error('No access token returned by Google');
    }

    // Fetch user email address
    const profileRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    if (!profileRes.ok) {
        throw new Error('Failed to fetch Google user email');
    }
    const profile = (await profileRes.json()) as { email?: string };
    const email = profile.email;
    if (!email) {
        throw new Error('Google account email not found');
    }

    const existing = await prisma.outreachConnection.findUnique({ where: { userId } });
    const refreshTokenToStore = tokens.refresh_token
        ? encodeSecret(tokens.refresh_token)
        : existing?.refreshTokenEncrypted;

    if (!refreshTokenToStore) {
        throw new Error('No refresh token received from Google. Please reconnect and allow offline access.');
    }

    const tokenExpiresAt = new Date(Date.now() + (tokens.expires_in || 3600) * 1000);

    await prisma.outreachConnection.upsert({
        where: { userId },
        create: {
            userId,
            provider: 'gmail',
            email,
            refreshTokenEncrypted: refreshTokenToStore,
            accessTokenEncrypted: encodeSecret(tokens.access_token),
            tokenExpiresAt,
            status: 'active',
            lastError: null,
        },
        update: {
            email,
            refreshTokenEncrypted: refreshTokenToStore,
            accessTokenEncrypted: encodeSecret(tokens.access_token),
            tokenExpiresAt,
            status: 'active',
            lastError: null,
        },
    });

    // Register Pub/Sub watch automatically if configured
    startGmailWatch(userId).catch((err) => {
        console.warn(`⚠️ [Autopilot] Gmail watch registration skipped for ${userId}:`, err.message);
    });

    return { email };
}

export async function getValidGmailAccessToken(userId: string): Promise<{ accessToken: string; email: string }> {
    const conn = await prisma.outreachConnection.findUnique({ where: { userId } });
    if (!conn || conn.status !== 'active') {
        throw new Error('Gmail is not connected for this user');
    }

    // Return cached access token if still valid for > 2 minutes
    const cached = decodeSecret(conn.accessTokenEncrypted);
    if (cached && conn.tokenExpiresAt && conn.tokenExpiresAt.getTime() > Date.now() + 120_000) {
        return { accessToken: cached, email: conn.email };
    }

    const refreshToken = decodeSecret(conn.refreshTokenEncrypted);
    if (!refreshToken) {
        await prisma.outreachConnection.update({
            where: { userId },
            data: { status: 'error', lastError: 'Missing refresh token' },
        });
        throw new Error('Missing Gmail refresh token');
    }

    const { clientId, clientSecret } = getOAuthConfig();
    const res = await fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            refresh_token: refreshToken,
            grant_type: 'refresh_token',
        }),
    });

    if (!res.ok) {
        const errText = await res.text();
        await prisma.outreachConnection.update({
            where: { userId },
            data: { status: 'revoked', lastError: `Refresh failed: ${errText.slice(0, 200)}` },
        });
        throw new Error(`Gmail token refresh failed: ${errText.slice(0, 200)}`);
    }

    const data = (await res.json()) as { access_token: string; expires_in?: number };
    await prisma.outreachConnection.update({
        where: { userId },
        data: {
            accessTokenEncrypted: encodeSecret(data.access_token),
            tokenExpiresAt: new Date(Date.now() + (data.expires_in || 3600) * 1000),
            status: 'active',
            lastError: null,
        },
    });

    return { accessToken: data.access_token, email: conn.email };
}

export async function sendThreadedGmail(params: {
    userId: string;
    to: string;
    subject: string;
    body: string;
    threadId?: string | null;
    inReplyTo?: string | null;
}): Promise<{ id: string; threadId: string; rfcMessageId: string }> {
    const { accessToken, email } = await getValidGmailAccessToken(params.userId);
    const subjectLine = params.threadId && !params.subject.toLowerCase().startsWith('re:')
        ? `Re: ${params.subject}`
        : params.subject;

    const rfcMessageId = `<autopilot-${Date.now()}-${Math.random().toString(36).slice(2, 10)}@leadhunterclub.com>`;
    const headers = [
        `From: ${email}`,
        `To: ${params.to}`,
        `Subject: ${subjectLine}`,
        `Message-ID: ${rfcMessageId}`,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset="UTF-8"',
    ];
    if (params.inReplyTo) {
        headers.push(`In-Reply-To: ${params.inReplyTo}`);
        headers.push(`References: ${params.inReplyTo}`);
    }

    const rawMessage = `${headers.join('\r\n')}\r\n\r\n${params.body}`;
    const raw = Buffer.from(rawMessage, 'utf8').toString('base64url');

    const payload: Record<string, string> = { raw };
    if (params.threadId) {
        payload.threadId = params.threadId;
    }

    const res = await fetch(`${GMAIL_API_BASE}/messages/send`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
    });

    if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Gmail send failed (${res.status}): ${errText.slice(0, 200)}`);
    }

    const data = (await res.json()) as { id: string; threadId: string };
    return { id: data.id, threadId: data.threadId, rfcMessageId };
}

export async function checkGmailThreadReply(params: {
    userId: string;
    threadId: string;
    senderEmail: string;
}): Promise<{ replied: boolean; snippet?: string; messageId?: string }> {
    const { accessToken } = await getValidGmailAccessToken(params.userId);
    const res = await fetch(`${GMAIL_API_BASE}/threads/${encodeURIComponent(params.threadId)}?format=metadata&metadataHeaders=From`, {
        headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) return { replied: false };

    const thread = (await res.json()) as {
        messages?: Array<{
            id: string;
            snippet?: string;
            payload?: { headers?: Array<{ name: string; value: string }> };
        }>;
    };

    const messages = thread.messages || [];
    const self = params.senderEmail.toLowerCase();

    for (const msg of messages) {
        const fromHeader = msg.payload?.headers?.find((h) => h.name.toLowerCase() === 'from')?.value || '';
        if (fromHeader && !fromHeader.toLowerCase().includes(self)) {
            return {
                replied: true,
                snippet: (msg.snippet || '').slice(0, 300),
                messageId: msg.id,
            };
        }
    }

    return { replied: false };
}

export async function disconnectGmail(userId: string): Promise<void> {
    await prisma.outreachConnection.deleteMany({ where: { userId } });
}

export async function startGmailWatch(userId: string): Promise<{ historyId?: string; expiration?: string } | null> {
    const topicName = process.env.GMAIL_PUBSUB_TOPIC || '';
    if (!topicName) return null;

    const { accessToken } = await getValidGmailAccessToken(userId);
    const res = await fetch(`${GMAIL_API_BASE}/watch`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            topicName,
            labelIds: ['INBOX'],
        }),
    });

    if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Gmail watch failed (${res.status}): ${errText.slice(0, 200)}`);
    }

    const data = (await res.json()) as { historyId?: string; expiration?: string };
    await prisma.outreachConnection.update({
        where: { userId },
        data: { lastHistoryId: data.historyId || undefined, lastError: null },
    });
    return data;
}

export async function renewAllGmailWatches(): Promise<{ renewed: number; failed: number }> {
    if (!process.env.GMAIL_PUBSUB_TOPIC) return { renewed: 0, failed: 0 };
    const conns = await prisma.outreachConnection.findMany({ where: { status: 'active' } });
    let renewed = 0;
    let failed = 0;
    for (const c of conns) {
        try {
            await startGmailWatch(c.userId);
            renewed++;
        } catch {
            failed++;
        }
    }
    return { renewed, failed };
}
