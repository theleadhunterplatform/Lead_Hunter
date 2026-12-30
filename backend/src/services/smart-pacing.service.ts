import prisma from '../lib/prisma';

const SETTING_KEY = 'smart_target_pacing_state';

export type PacingTier = 'hot' | 'warm' | 'cold' | 'sleep';

export interface PacingState {
    empty_streak: number;
    last_run_at: string | null;
    next_run_at: string | null;
    tier: PacingTier;
    interval_label: string;
    last_saved: number;
}

export type PacingMap = Record<string, PacingState>;

function computeTierAndDelay(emptyStreak: number): {
    tier: PacingTier;
    intervalMs: number;
    interval_label: string;
} {
    if (emptyStreak <= 0) {
        return { tier: 'hot', intervalMs: 30 * 60 * 1000, interval_label: '30m' };
    }
    if (emptyStreak <= 2) {
        return { tier: 'warm', intervalMs: 60 * 60 * 1000, interval_label: '1h' };
    }
    if (emptyStreak <= 5) {
        return { tier: 'cold', intervalMs: 2 * 60 * 60 * 1000, interval_label: '2h' };
    }
    return { tier: 'sleep', intervalMs: 6 * 60 * 60 * 1000, interval_label: '6h' };
}

export function getDefaultPacingState(): PacingState {
    return {
        empty_streak: 0,
        last_run_at: null,
        next_run_at: null,
        tier: 'hot',
        interval_label: '30m',
        last_saved: 0,
    };
}

export async function getAllPacingStates(): Promise<PacingMap> {
    try {
        const row = await prisma.setting.findUnique({ where: { key: SETTING_KEY } });
        if (!row?.value || typeof row.value !== 'object' || Array.isArray(row.value)) {
            return {};
        }
        return row.value as unknown as PacingMap;
    } catch {
        return {};
    }
}

export function isPacingDue(key: string, map: PacingMap, nowMs = Date.now()): boolean {
    const state = map[key];
    if (!state?.next_run_at) return true;
    const dueMs = new Date(state.next_run_at).getTime();
    if (!Number.isFinite(dueMs)) return true;
    return nowMs >= dueMs;
}

export async function recordPacingResult(key: string, savedCount: number): Promise<PacingState> {
    const now = new Date();
    const map = await getAllPacingStates();
    const prev = map[key];
    const emptyStreak = savedCount > 0 ? 0 : (prev?.empty_streak ?? 0) + 1;
    const { tier, intervalMs, interval_label } = computeTierAndDelay(emptyStreak);

    const nextState: PacingState = {
        empty_streak: emptyStreak,
        last_run_at: now.toISOString(),
        next_run_at: new Date(now.getTime() + intervalMs).toISOString(),
        tier,
        interval_label,
        last_saved: savedCount,
    };

    map[key] = nextState;

    try {
        await prisma.setting.upsert({
            where: { key: SETTING_KEY },
            update: { value: map as any },
            create: {
                key: SETTING_KEY,
                value: map as any,
                description: 'Smart Target Pacing adaptive backoff state for keywords and watchlist targets',
            },
        });
    } catch (err: any) {
        console.warn('[SmartTargetPacing] Failed to persist state:', err?.message || err);
    }

    return nextState;
}
