/**
 * Course grammar: `planCourse(seed, difficulty)` picks the course-wide
 * parameters and an ordered list of segment specs. Weights shift from long
 * easy runs at difficulty 1 to jump/rail/magnet/mover mixes at 5.
 */
import { createRng, deriveSeed } from './rng.ts';
import { TIER, tierValue } from './constraints.ts';
import { PALETTES } from './segments.ts';
import { SEGMENT_KINDS, type Course, type Difficulty, type SegmentKind, type SegmentSpec } from './types.ts';

/** Grammar weights per difficulty (index = difficulty − 1), in `SEGMENT_KINDS` order. */
const WEIGHTS: Record<SegmentKind, readonly number[]> = {
    straight: [5, 4, 3, 2, 2],
    turn: [4, 4, 4, 3, 3],
    drop: [1, 2, 2, 2, 2],
    halfpipe: [1, 2, 2, 2, 2],
    gap: [0, 2, 3, 3, 3],
    rail: [0, 0, 1, 2, 2],
    magnet: [0, 0, 0, 1, 2],
    gauntlet: [0, 1, 2, 2, 3],
    branch: [0, 0, 1, 1, 2],
};

export function clampDifficulty(d: number): Difficulty {
    return Math.min(5, Math.max(1, Math.round(d))) as Difficulty;
}

export function planCourse(seed: number, difficultyIn: number): Course {
    const difficulty = clampDifficulty(difficultyIn);
    const rng = createRng(`course/${seed >>> 0}/${Math.floor(seed / 4294967296)}/${difficulty}`);
    const count = Math.max(3, tierValue(TIER.segments, difficulty) + rng.int(-1, 1));
    const weights = SEGMENT_KINDS.map((k) => WEIGHTS[k][difficulty - 1] ?? 0);
    const segments: SegmentSpec[] = [];
    let prev: SegmentKind | null = null;
    for (let i = 0; i < count; i++) {
        // Never repeat a kind back to back; keep the last segment a simple run-out into the finish.
        const w = weights.map((v, j) => (SEGMENT_KINDS[j] === prev ? 0 : v));
        const kind = SEGMENT_KINDS[rng.weighted(w)] as SegmentKind;
        const tier = Math.max(1, difficulty - (rng.chance(0.35) ? 1 : 0));
        segments.push({ kind, seed: deriveSeed(seed, `${i}`), tier });
        prev = kind;
    }
    return {
        seed,
        difficulty,
        width: tierValue(TIER.width, difficulty),
        cruise: tierValue(TIER.cruise, difficulty),
        palette: rng.int(0, PALETTES.length - 1),
        segments,
    };
}
