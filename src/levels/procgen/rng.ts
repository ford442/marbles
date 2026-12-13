/**
 * Seeded RNG for the level generator: sfc32 state seeded through a
 * cyrb128-style string/number hash. Integer arithmetic only (`Math.imul`,
 * `>>>`, one division by 2^32), so every JS engine produces the same stream.
 * Never use `Math.random` anywhere under `src/levels/procgen/`.
 */

export interface Rng {
    /** Uniform in [0, 1). */
    next(): number;
    /** Uniform in [lo, hi). */
    range(lo: number, hi: number): number;
    /** Uniform integer in [lo, hi] (both inclusive). */
    int(lo: number, hi: number): number;
    chance(p: number): boolean;
    pick<T>(items: readonly T[]): T;
    /** Index into `weights` drawn in proportion to them (all zero: index 0). */
    weighted(weights: readonly number[]): number;
    /** An independent child stream, derived from this stream's seed and `label` (does not advance this one). */
    fork(label: string | number): Rng;
    /** The 32-bit seed words this stream started from, for `fork`/debugging. */
    readonly seedWords: readonly [number, number, number, number];
}

/** Hash any string/number key to four 32-bit words (cyrb128). */
export function hashSeed(key: string | number): [number, number, number, number] {
    const str = typeof key === 'number' ? `n${(key >>> 0).toString(16)}:${Math.floor(key / 4294967296) >>> 0}` : `s${key}`;
    let h1 = 1779033703;
    let h2 = 3144134277;
    let h3 = 1013904242;
    let h4 = 2773480762;
    for (let i = 0; i < str.length; i++) {
        const k = str.charCodeAt(i);
        h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
        h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
        h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
        h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
    }
    h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
    h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
    h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
    h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
    return [(h1 ^ h2 ^ h3 ^ h4) >>> 0, (h2 ^ h1) >>> 0, (h3 ^ h1) >>> 0, (h4 ^ h1) >>> 0];
}

/** A 32-bit seed derived from a parent seed and a label: how sub-seeds are minted. */
export function deriveSeed(parent: number, label: string | number): number {
    return hashSeed(`${parent >>> 0}/${label}`)[0];
}

/** sfc32 over four seed words. */
export function createRng(seed: string | number): Rng {
    const words = hashSeed(seed);
    let [a, b, c, d] = words;
    const next = (): number => {
        const t = (((a + b) | 0) + d) | 0;
        d = (d + 1) | 0;
        a = b ^ (b >>> 9);
        b = (c + (c << 3)) | 0;
        c = (c << 21) | (c >>> 11);
        c = (c + t) | 0;
        return (t >>> 0) / 4294967296;
    };
    // sfc32 warm-up (the reference seeding discards 12 outputs).
    for (let i = 0; i < 12; i++) next();
    const rng: Rng = {
        next,
        range: (lo, hi) => lo + (hi - lo) * next(),
        int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
        chance: (p) => next() < p,
        pick: (items) => {
            if (items.length === 0) throw new Error('rng.pick: empty list');
            return items[Math.floor(next() * items.length)] as never;
        },
        weighted: (weights) => {
            let total = 0;
            for (const w of weights) total += w > 0 ? w : 0;
            if (!(total > 0)) return 0;
            let r = next() * total;
            for (let i = 0; i < weights.length; i++) {
                const w = weights[i]! > 0 ? weights[i]! : 0;
                if (r < w) return i;
                r -= w;
            }
            return weights.length - 1;
        },
        fork: (label) => createRng(`${words.join(',')}/${label}`),
        seedWords: words,
    };
    return rng;
}
