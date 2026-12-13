/**
 * sin/cos from `+ − × ÷` only. `Math.sin`/`Math.cos` are implementation-
 * defined in the last ulp (the ranked-run docs call this out), and the
 * generator must emit byte-identical JSON in Node and in a browser, so the
 * layout never calls them. Plain IEEE arithmetic is exact across engines.
 */

const TWO_PI = 6.283185307179586;
const PI = 3.141592653589793;

/** Taylor series after reducing to [-π, π]; ~1e-15 accurate, which is far beyond the 0.01 m output grid. */
export function sinCos(rad: number): { sin: number; cos: number } {
    let x = rad;
    // Fixed-step reduction (no Math.floor/%): angles here are a few turns at most.
    while (x > PI) x -= TWO_PI;
    while (x < -PI) x += TWO_PI;
    const x2 = x * x;
    let sin = x;
    let cos = 1;
    let ts = x;
    let tc = 1;
    for (let n = 1; n <= 12; n++) {
        tc = (-tc * x2) / ((2 * n - 1) * (2 * n));
        ts = (-ts * x2) / ((2 * n) * (2 * n + 1));
        cos += tc;
        sin += ts;
    }
    return { sin, cos };
}

export const DEG = PI / 180;

export function sinCosDeg(deg: number): { sin: number; cos: number } {
    return sinCos(deg * DEG);
}

/** Round to the 1 cm output grid. `+ 0` turns -0 into 0 so it never prints as "-0". */
export function r2(v: number): number {
    return Math.round(v * 100) / 100 + 0;
}
