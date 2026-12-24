import fs from 'fs';
import path from 'path';
import prisma from '../lib/prisma';

const OLLAMA_URL = (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
const OLLAMA_CHAT_MODEL = process.env.OLLAMA_CHAT_MODEL || 'qwen2.5:3b';
const OLLAMA_EMBED_MODEL = process.env.OLLAMA_EMBED_MODEL || 'nomic-embed-text';

interface RagChunk {
    source: string;
    text: string;
    embedding: number[];
}

interface RagIndexFile {
    signature: string;
    chunks: RagChunk[];
}

let cachedChunks: RagChunk[] | null = null;
let cachedSignature = '';

function resolveBookDir(): string | null {
    const candidates = [
        path.resolve(__dirname, '../../../book'),
        path.resolve(process.cwd(), '../book'),
        path.resolve(process.cwd(), 'book'),
        '/home/ubuntu/Lead_Hunter/book',
    ];
    for (const dir of candidates) {
        if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir;
    }
    return null;
}

function getIndexFilePath(): string {
    const dataDir = path.resolve(__dirname, '../../data');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    return path.join(dataDir, 'playbook-rag-index.json');
}

function splitIntoChunks(text: string, maxLen = 550, overlap = 80): string[] {
    const clean = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (!clean) return [];
    const chunks: string[] = [];
    let start = 0;
    while (start < clean.length) {
        let end = Math.min(clean.length, start + maxLen);
        if (end < clean.length) {
            const breakAt = clean.lastIndexOf('\n', end);
            if (breakAt > start + 200) end = breakAt;
        }
        const slice = clean.slice(start, end).trim();
        if (slice.length >= 40) chunks.push(slice);
        if (end >= clean.length) break;
        start = Math.max(end - overlap, start + 100);
    }
    return chunks;
}

function cosineSimilarity(a: number[], b: number[]): number {
    if (a.length !== b.length || a.length === 0) return 0;
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i++) {
        dot += a[i] * b[i];
        normA += a[i] * a[i];
        normB += b[i] * b[i];
    }
    const denom = Math.sqrt(normA) * Math.sqrt(normB);
    return denom > 0 ? dot / denom : 0;
}

export async function embedText(text: string): Promise<number[] | null> {
    try {
        const res = await fetch(`${OLLAMA_URL}/api/embeddings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: OLLAMA_EMBED_MODEL, prompt: text.slice(0, 2000) }),
            signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { embedding?: number[] };
        return Array.isArray(data.embedding) ? data.embedding : null;
    } catch {
        return null;
    }
}

export async function ensurePlaybookRagIndex(): Promise<RagChunk[]> {
    const bookDir = resolveBookDir();
    if (!bookDir) return [];

    const mdFiles = fs
        .readdirSync(bookDir)
        .filter((f) => f.toLowerCase().endsWith('.md'))
        .sort();

    if (mdFiles.length === 0) return [];

    const sigParts = mdFiles.map((f) => {
        const st = fs.statSync(path.join(bookDir, f));
        return `${f}:${st.size}:${Math.floor(st.mtimeMs)}`;
    });
    const signature = sigParts.join('|');

    if (cachedChunks && cachedSignature === signature) {
        return cachedChunks;
    }

    const indexPath = getIndexFilePath();
    if (fs.existsSync(indexPath)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as RagIndexFile;
            if (parsed.signature === signature && Array.isArray(parsed.chunks) && parsed.chunks.length > 0) {
                cachedChunks = parsed.chunks;
                cachedSignature = signature;
                return cachedChunks;
            }
        } catch {
            // Rebuild index cleanly
        }
    }

    console.log(`📚 [PlaybookAI] Indexing ${mdFiles.length} playbook files into RAG...`);
    const built: RagChunk[] = [];

    for (const file of mdFiles) {
        const content = fs.readFileSync(path.join(bookDir, file), 'utf8');
        const parts = splitIntoChunks(content);
        for (const text of parts) {
            const embedding = await embedText(`[${file}]\n${text}`);
            if (embedding) {
                built.push({ source: file, text, embedding });
            }
        }
    }

    if (built.length > 0) {
        fs.writeFileSync(indexPath, JSON.stringify({ signature, chunks: built }), 'utf8');
        cachedChunks = built;
        cachedSignature = signature;
        console.log(`✅ [PlaybookAI] Indexed ${built.length} chunks from ${mdFiles.length} playbook files.`);
    }

    return built;
}

export async function retrievePlaybookChunks(query: string, topK = 3): Promise<Array<{ source: string; text: string }>> {
    try {
        const index = await ensurePlaybookRagIndex();
        if (index.length === 0) return [];
        const qVec = await embedText(query);
        if (!qVec) return [];

        return index
            .map((chunk) => ({
                source: chunk.source,
                text: chunk.text,
                score: cosineSimilarity(qVec, chunk.embedding),
            }))
            .sort((a, b) => b.score - a.score)
            .slice(0, topK)
            .map(({ source, text }) => ({ source, text }));
    } catch {
        return [];
    }
}

export async function getUserPastEmailContext(userId?: string | null): Promise<string> {
    if (!userId) return '';

    try {
        const [repliedLeads, recentExamples] = await Promise.all([
            prisma.outreachLead.findMany({
                where: { userId, status: 'replied' },
                include: {
                    messages: {
                        where: { direction: 'outbound', status: 'sent' },
                        orderBy: { step: 'desc' },
                        take: 1,
                    },
                },
                orderBy: { repliedAt: 'desc' },
                take: 2,
            }),
            prisma.outreachStyleExample.findMany({
                where: { userId },
                orderBy: { createdAt: 'desc' },
                take: 3,
            }),
        ]);

        const lines: string[] = [];

        for (const l of repliedLeads) {
            const m = l.messages[0];
            if (m?.body) {
                lines.push(`[Winning Email That Got a Client Reply - Step ${m.step}]:\n${m.body.slice(0, 450)}`);
            }
        }

        for (const ex of recentExamples) {
            lines.push(`[Recent Approved/Edited Email - Step ${ex.step} (${ex.source})]:\n${ex.body.slice(0, 450)}`);
        }

        return lines.join('\n\n');
    } catch {
        return '';
    }
}

export async function chatWithOllama(prompt: string, system: string, jsonMode = false): Promise<string> {
    const res = await fetch(`${OLLAMA_URL}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model: OLLAMA_CHAT_MODEL,
            messages: [
                { role: 'system', content: system },
                { role: 'user', content: prompt },
            ],
            stream: false,
            ...(jsonMode ? { format: 'json' } : {}),
            options: { temperature: 0.65 },
        }),
        signal: AbortSignal.timeout(45_000),
    });

    if (!res.ok) {
        const err = await res.text();
        throw new Error(`Ollama failed (${res.status}): ${err.slice(0, 200)}`);
    }

    const data = (await res.json()) as { message?: { content?: string } };
    const content = (data.message?.content || '').trim();
    if (!content) throw new Error('Ollama returned empty response');
    return content;
}
