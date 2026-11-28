/**
 * Launch links: `?map=<levelId>` opens a shipped level, and
 * `?map=workshop:<id>` fetches a published workshop map from the Marbles API,
 * registers it as level `workshop:<id>` and opens it. Add `&ranked=1` for a
 * server-verified run against that map's leaderboard.
 */
import { getLevel, registerCustomLevel } from './catalog.js';
import { structuralErrors } from './map-normalize.js';
import type { LevelLoader } from '../game/systems/level-loader.ts';
import type { InitLevelMenu } from '../init/level-menu.ts';
import type { MapDefinition } from '../types/map.ts';

export const WORKSHOP_PREFIX = 'workshop:';
/** Workshop ids are UUIDs (backend/storage); anything else is rejected before a request. */
const WORKSHOP_ID = /^[0-9a-f-]{8,64}$/i;

export type LaunchLinkGame = Partial<Pick<LevelLoader, 'loadLevel'> & Pick<InitLevelMenu, 'hideLevelSelection'>>;

/** `?map=` as a level id, or null. */
export function launchMapParam(search: string = typeof location !== 'undefined' ? location.search : ''): string | null {
    const raw = new URLSearchParams(search).get('map');
    return raw ? raw.trim() : null;
}

/** Fetch and register a workshop map; resolves to its level id. */
export async function registerWorkshopMap(id: string): Promise<string> {
    if (!WORKSHOP_ID.test(id)) throw new Error(`"${id}" is not a workshop map id`);
    const { fetchWorkshopMap } = await import('../game/network/ranked-api.ts');
    const record = await fetchWorkshopMap(id);
    if (!record) throw new Error('Workshop map not found (or the API is not configured).');
    const mapDef = JSON.parse(record.mapJson) as MapDefinition;
    const problems = structuralErrors(mapDef);
    if (problems.length) throw new Error(`Workshop map is malformed: ${problems.slice(0, 3).join('; ')}`);
    return registerCustomLevel(mapDef, `${WORKSHOP_PREFIX}${id}`);
}

/** Open the level a launch link names (after `game.init()`); no-op without `?map=`. */
export async function applyLaunchLink(game: LaunchLinkGame): Promise<void> {
    const param = launchMapParam();
    if (!param || typeof game.loadLevel !== 'function') return;
    let levelId: string;
    try {
        levelId = param.startsWith(WORKSHOP_PREFIX)
            ? await registerWorkshopMap(param.slice(WORKSHOP_PREFIX.length))
            : param;
    } catch (e) {
        console.warn('[LINK]', (e instanceof Error && e.message) || e);
        return;
    }
    if (!getLevel(levelId)) {
        console.warn(`[LINK] No level "${levelId}"`);
        return;
    }
    game.hideLevelSelection?.(() => game.loadLevel?.(levelId));
}
