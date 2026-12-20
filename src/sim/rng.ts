/**
 * The sim's only source of randomness: mulberry32, whose whole state is one
 * u32, so it hashes and snapshots for free. Gameplay that must replay (ranked
 * runs, rollback) draws from `sim.rng`, never `Math.random`.
 */

/** One mulberry32 draw from `state`: [next state, value in [0, 1)]. */
function draw(state: number): [number, number] {
    const a = (state + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return [a, ((t ^ (t >>> 14)) >>> 0) / 4294967296];
}

export class SimRng {
    state: number;

    constructor(seed = 0) {
        this.state = seed >>> 0;
    }

    /** Uniform in [0, 1). */
    next(): number {
        const [state, value] = draw(this.state);
        this.state = state;
        return value;
    }

    /** Integer in [0, n). */
    int(n: number): number {
        return Math.floor(this.next() * n);
    }
}

/**
 * A `Math.random`-shaped generator (the headless level build seeds zone code
 * with it while it runs).
 */
export function seededRandom(seed: number): () => number {
    const rng = new SimRng(seed);
    return () => rng.next();
}
