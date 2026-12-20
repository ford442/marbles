/**
 * Whether the next level load should be a ranked run, and the handle the
 * frame loop drives while one is active. Tiny on purpose: it lives in the
 * main chunk, while the run itself (ranked-run.ts, the headless world build,
 * ghost racing) is a lazy chunk loaded only when a ranked run starts.
 */
import type { Sim, SimEvent } from '../../sim/sim.ts';
import type { AbilityMask } from '../../types/map.ts';
import type { ZoneScope } from '../../zone-setup/primitives.ts';

export const RANKED_PREF_KEY = 'marbles3d_ranked_runs';
/** Default number of leaderboard ghosts raced in a ranked run (`?ghosts=N`, 0–10). */
export const DEFAULT_RACE_GHOSTS = 3;
export const MAX_RACE_GHOSTS = 10;

/**
 * Abilities a ranked run allows: only the ground jump, which is a sim command
 * (recorded in the input track). Its airborne half (wall launch, double jump)
 * is skipped in ranked runs (abilities/jump.js).
 */
export const RANKED_ABILITY_MASK: AbilityMask = Object.freeze({ enabled: ['jump'], disabled: ['doublejump'] });

/** What the frame loop, logic and cleanup call on an active ranked run. */
export interface RankedRunHandle {
    readonly levelId: string;
    /** The run owns the player marble's physics (true from build until dispose). */
    readonly active: boolean;
    /** Started at the countdown's GO; steps before that don't count. */
    readonly armed: boolean;
    readonly finished: boolean;
    /** Official run time: steps × 1/60 s. */
    readonly timeSec: number;
    /** Simulated seconds of the run world (drives kinematic visuals). */
    readonly simTime: number;
    /** The run's sim (in the run world): it owns the player's physics while the run is active. */
    readonly sim: Sim;
    arm(): void;
    /**
     * One fixed step (main-thread backend; the loop's clock decides how many):
     * the player's command (`game.playerCommands`) into the run's sim, recorded.
     * The sim's events are appended to `events`.
     */
    step(events?: SimEvent[]): void;
    /** Push kinematic poses and ghost transforms for this frame. */
    syncVisuals(zoneScope: ZoneScope | null | undefined, setTransform: Parameters<ZoneScope['syncVisuals']>[0]): void;
    tickGhosts(): void;
    dispose(): void;
}

function readPref(): boolean {
    try {
        return localStorage.getItem(RANKED_PREF_KEY) === '1';
    } catch {
        return false;
    }
}

/** `?ranked=1` forces a ranked run, `?ranked=0` forbids one; otherwise the saved toggle. */
export function isRankedRequested(search: string = typeof location !== 'undefined' ? location.search : ''): boolean {
    const flag = new URLSearchParams(search).get('ranked');
    if (flag === '1') return true;
    if (flag === '0') return false;
    return readPref();
}

export function setRankedPreference(enabled: boolean): void {
    try {
        localStorage.setItem(RANKED_PREF_KEY, enabled ? '1' : '0');
    } catch {
        // private mode: the toggle just doesn't persist
    }
}

export function getRankedPreference(): boolean {
    return readPref();
}

/** Ghosts to race (`?ghosts=N`). */
export function raceGhostCount(search: string = typeof location !== 'undefined' ? location.search : ''): number {
    const raw = new URLSearchParams(search).get('ghosts');
    if (raw === null) return DEFAULT_RACE_GHOSTS;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) ? Math.min(Math.max(n, 0), MAX_RACE_GHOSTS) : DEFAULT_RACE_GHOSTS;
}
