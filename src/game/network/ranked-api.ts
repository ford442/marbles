/**
 * Ranked runs, race ghosts and workshop publish against the Marbles API
 * (backend/storage, `/v1/marbles/*`). Lazy-loaded by ranked runs and the
 * editor; normal play never downloads it.
 *
 * Everything that sends player data needs the same opt-in as cloud sync
 * (Settings → Cloud, `isCloudEnabled()`); reads only need an API URL.
 */
import { apiFetch, getApiUrl, getDisplayName, isCloudEnabled } from './cloud-client.ts';
import { decodeReplayString, type ReplayFrame } from '../systems/replay-codec.ts';

export interface RunSubmission {
    levelId: string;
    mapHash: string;
    marbleId: string;
    /** `m3i1:` input track (src/game/ranked/input-track.ts). */
    inputs: string;
    claimedSteps: number;
}

export type RunStatus = 'verified' | 'rejected' | 'pending' | 'offline' | 'error';

export interface RunResult {
    status: RunStatus;
    runId?: string;
    timeSec?: number;
    steps?: number;
    rank?: number | null;
    reason?: string | null;
}

/** A leaderboard ghost decoded for racing. */
export interface RaceGhost {
    ghostId: string;
    rank: number;
    displayName: string;
    timeSec: number;
    marbleId: string;
    frames: ReplayFrame[];
}

async function errorText(res: Response): Promise<string> {
    try {
        const body = (await res.json()) as { detail?: unknown };
        const d = body.detail;
        if (typeof d === 'string') return d;
        if (d && typeof d === 'object' && 'message' in d) return String((d as { message: unknown }).message);
        return JSON.stringify(d ?? body);
    } catch {
        return `HTTP ${res.status}`;
    }
}

/** Submit a finished ranked run; the server replays it before it can rank. */
export async function submitRun(sub: RunSubmission): Promise<RunResult> {
    if (!isCloudEnabled()) {
        return { status: 'offline', reason: 'Turn on Cloud in Settings to submit ranked runs.' };
    }
    try {
        const res = await apiFetch('/v1/marbles/runs', {
            method: 'POST',
            body: JSON.stringify({ ...sub, displayName: getDisplayName() }),
        });
        if (!res) return { status: 'offline', reason: 'No API configured.' };
        if (!res.ok) return { status: 'error', reason: await errorText(res) };
        return (await res.json()) as RunResult;
    } catch (e) {
        return { status: 'error', reason: (e instanceof Error && e.message) || 'network error' };
    }
}

interface BoardRow { rank?: number; ghostId?: string; displayName?: string; timeSec?: number; bestTime?: number; marbleId?: string }

/** The top `count` verified runs' ghosts for a level (best first). */
export async function fetchRaceGhosts(levelId: string, count: number): Promise<RaceGhost[]> {
    if (!getApiUrl() || count <= 0) return [];
    try {
        const res = await apiFetch(`/v1/marbles/leaderboards/${encodeURIComponent(levelId)}?limit=${count}`);
        if (!res?.ok) return [];
        const rows = ((await res.json()) as { entries?: BoardRow[] }).entries ?? [];
        const ghosts = await Promise.all(rows.slice(0, count).map(async (row, i): Promise<RaceGhost | null> => {
            if (!row.ghostId) return null;
            const g = await apiFetch(`/v1/marbles/ghosts/${encodeURIComponent(row.ghostId)}`);
            if (!g?.ok) return null;
            const data = (await g.json()) as { blob?: unknown };
            if (typeof data.blob !== 'string') return null;
            try {
                return {
                    ghostId: row.ghostId,
                    rank: row.rank ?? i + 1,
                    displayName: row.displayName ?? 'Player',
                    timeSec: row.timeSec ?? row.bestTime ?? 0,
                    marbleId: row.marbleId ?? '',
                    frames: decodeReplayString(data.blob).frames,
                };
            } catch {
                return null;
            }
        }));
        return ghosts.filter((g): g is RaceGhost => g !== null);
    } catch (e) {
        console.warn('[RANKED] Race ghosts unavailable:', e);
        return [];
    }
}

export interface WorkshopMapRecord {
    id: string;
    title?: string;
    name?: string;
    status?: string;
    mapJson: string;
}

/** A published workshop map by id (`?map=workshop:<id>`). */
export async function fetchWorkshopMap(id: string): Promise<WorkshopMapRecord | null> {
    if (!getApiUrl()) return null;
    try {
        const res = await apiFetch(`/v1/marbles/workshop/${encodeURIComponent(id)}`);
        if (!res?.ok) return null;
        const record = (await res.json()) as WorkshopMapRecord;
        return typeof record.mapJson === 'string' ? record : null;
    } catch (e) {
        console.warn('[WORKSHOP] Fetch failed:', e);
        return null;
    }
}

/** The server's daily course (`GET /v1/marbles/daily`): a generated map served as `workshop:<mapId>`. */
export interface DailyCourse {
    date: string;
    mapId: string;
    levelId: string;
    title: string;
    difficulty: string;
    mapHash: string;
    verifiedTimeSec: number;
    verifiedSteps: number;
    shareUrl: string;
}

/** Today's (or the given UTC day's) daily course, generated and verified by the server; null when unavailable. */
export async function fetchDailyCourse(date?: string): Promise<DailyCourse | null> {
    if (!getApiUrl()) return null;
    try {
        const res = await apiFetch(date ? `/v1/marbles/daily/${encodeURIComponent(date)}` : '/v1/marbles/daily');
        if (!res?.ok) return null;
        const body = (await res.json()) as DailyCourse;
        return typeof body.mapId === 'string' ? body : null;
    } catch (e) {
        console.warn('[DAILY] Fetch failed:', e);
        return null;
    }
}

export interface PublishRequest {
    mapJson: string;
    solution: { marbleId: string; inputs: string; claimedSteps: number };
    title?: string;
    description?: string;
    tags?: string[];
}

export interface PublishResult {
    ok: boolean;
    id?: string;
    status?: string;
    shareUrl?: string;
    verifiedTimeSec?: number;
    error?: string;
}

/** Publish an editor map with its verified solution; it lands in the moderation queue. */
export async function publishWorkshopMap(req: PublishRequest): Promise<PublishResult> {
    if (!isCloudEnabled()) return { ok: false, error: 'Turn on Cloud in Settings to publish.' };
    try {
        const res = await apiFetch('/v1/marbles/workshop', { method: 'POST', body: JSON.stringify(req) });
        if (!res) return { ok: false, error: 'No API configured.' };
        if (!res.ok) return { ok: false, error: await errorText(res) };
        return { ok: true, ...((await res.json()) as Omit<PublishResult, 'ok'>) };
    } catch (e) {
        return { ok: false, error: (e instanceof Error && e.message) || 'network error' };
    }
}

/** The in-game link for a published map. */
export function workshopPlayUrl(id: string, base: string = typeof location !== 'undefined' ? location.href : 'http://localhost/'): string {
    const url = new URL(base);
    url.search = '';
    url.hash = '';
    url.searchParams.set('map', `workshop:${id}`);
    return url.href;
}
