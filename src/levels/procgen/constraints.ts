/**
 * Grammar constraints: the numbers a generated segment must stay inside so
 * the reference marble (classic_red, `REFERENCE_MARBLE`) can finish it, and
 * the tier tables that scale them with difficulty.
 */
import { JUMP_DV_MAX } from '../../abilities/movement-tuning.js';

export const GRAVITY = 9.81;

/** Steepest slope (rise/run) any generated piece may have. */
export const MAX_SLOPE = 0.3;
/** Shortest landing slab after a gap, rail or drop (m). */
export const MIN_LANDING = 8;
/** Horizontal speed (m/s) the jump envelope assumes at take-off. */
export const REF_JUMP_SPEED = 6;
/** Take-off Δv of the envelope: a full-charge ground jump. */
export const REF_JUMP_DV = JUMP_DV_MAX;
/** Share of the ballistic range a gap may use; the rest is margin for the autopilot and a human. */
export const GAP_SAFETY = 0.7;
/** The autopilot fires its jump this far before the lip, and wants this much landing slab past the far edge. */
export const TAKEOFF_LEAD = 1.4;
export const LANDING_MARGIN = 1.0;

/**
 * Horizontal distance a jump covers before the marble is back down at `dy`
 * metres above (+) or below (-) its take-off height.
 */
export function jumpRange(speed: number, dv: number, dy: number): number {
    const disc = dv * dv - 2 * GRAVITY * dy;
    if (disc < 0) return 0;
    return (speed * (dv + Math.sqrt(disc))) / GRAVITY;
}

/** Widest gap (lip to lip) the reference marble is allowed to be asked to jump with a landing `dy` above the take-off. */
export function maxGap(dy: number): number {
    return GAP_SAFETY * jumpRange(REF_JUMP_SPEED, REF_JUMP_DV, dy) - TAKEOFF_LEAD - LANDING_MARGIN;
}

/** Per-difficulty parameters: index = difficulty/tier − 1. */
export const TIER = {
    width: [10, 9, 8, 7, 6.5],
    cruise: [6.5, 7, 7.5, 8, 8.5],
    segments: [4, 5, 7, 8, 10],
    /** Downhill slope (rise/run, positive = down) ceiling for a straight. */
    maxDown: [0.08, 0.12, 0.16, 0.2, 0.24],
    /** Gap lip-to-lip upper bound, before `maxGap` clamps it. */
    gap: [2.5, 3.5, 4.5, 5.5, 6.5],
    drop: [1.5, 2.2, 3, 4, 5],
    /** Half-pipe side angle (deg). */
    pipeAngle: [30, 35, 40, 45, 50],
    /** Corner banking (deg). */
    bank: [0, 4, 6, 8, 10],
    /** Share of the width the gauntlet leaves free. */
    corridor: [0.62, 0.56, 0.5, 0.44, 0.4],
    movers: [2, 2, 3, 4, 5],
    moverPeriod: [4.5, 4, 3.5, 3.1, 2.8],
    chasm: [8, 10, 12, 14, 16],
    lift: [5.5, 6, 6.5, 7, 7.5],
} as const;

export function tierValue(table: readonly number[], tier: number): number {
    const i = Math.min(Math.max(Math.round(tier), 1), table.length) - 1;
    return table[i] as number;
}

/** What a segment emitter measured about itself, checked by `constraintProblems`. */
export interface SegmentFacts {
    /** |rise/run| of every sloped piece. */
    slopes: number[];
    gaps: Array<{ gap: number; dy: number }>;
    /** Length of every landing slab after a gap/rail/drop/lift. */
    landings: number[];
    /** Narrowest free corridor (m) of any obstacle. */
    corridors: number[];
}

export function emptyFacts(): SegmentFacts {
    return { slopes: [], gaps: [], landings: [], corridors: [] };
}

/** Static grammar check: slope, gap-vs-envelope, landing size, corridor width. */
export function constraintProblems(facts: SegmentFacts, where = 'segment'): string[] {
    const problems: string[] = [];
    for (const s of facts.slopes) {
        if (s > MAX_SLOPE + 1e-9) problems.push(`${where}: slope ${s.toFixed(3)} exceeds ${MAX_SLOPE}`);
    }
    for (const { gap, dy } of facts.gaps) {
        const limit = maxGap(dy);
        if (gap > limit + 1e-9) problems.push(`${where}: gap ${gap} m exceeds the jump envelope ${limit.toFixed(2)} m`);
    }
    for (const l of facts.landings) {
        if (l < MIN_LANDING - 1e-9) problems.push(`${where}: landing ${l} m is shorter than ${MIN_LANDING} m`);
    }
    for (const c of facts.corridors) {
        if (c < 2.2 - 1e-9) problems.push(`${where}: free corridor ${c} m is narrower than 2.2 m`);
    }
    return problems;
}
