/**
 * Deterministic sine / cosine for aim directions (ranked runs and the live game
 * both move the marble through `sim/movement.ts`, which evaluates aim here).
 *
 * `Math.sin` / `Math.cos` are not specified bit-exactly: V8 (Chrome, Edge,
 * Node) ships an fdlibm port, other engines may use the platform libm. A
 * ranked run is replayed on the server, so the aim direction a recorded step
 * pushes the marble in must not depend on the engine that recorded it. Aim is
 * quantised to `YAW_UNITS` per turn and evaluated here with plain IEEE-754
 * `+` / `*` (exactly rounded and identical in every JS engine; JS never
 * contracts them into FMAs), using a Taylor series on the first octant and
 * exact symmetries for the rest.
 */

/**
 * Aim resolution: units per full turn (1/16°), so whole-degree aims (the
 * editor, the autopilot, authored solutions) convert exactly.
 */
export const YAW_UNITS = 5760;

const QUARTER = YAW_UNITS / 4;
const OCTANT = YAW_UNITS / 8;
/** Radians per unit (one correctly rounded constant, so identical everywhere). */
const RAD_PER_UNIT = (2 * Math.PI) / YAW_UNITS;

// 1/n! for the odd (sin) and even (cos) terms, computed once with exact
// IEEE division of integers (deterministic).
const S3 = 1 / 6;
const S5 = 1 / 120;
const S7 = 1 / 5040;
const S9 = 1 / 362880;
const S11 = 1 / 39916800;
const S13 = 1 / 6227020800;
const S15 = 1 / 1307674368000;
const S17 = 1 / 355687428096000;
const C2 = 1 / 2;
const C4 = 1 / 24;
const C6 = 1 / 720;
const C8 = 1 / 40320;
const C10 = 1 / 3628800;
const C12 = 1 / 479001600;
const C14 = 1 / 87178291200;
const C16 = 1 / 20922789888000;

/** sin(x) for |x| ≤ π/4 (truncation error < 1e-19). */
function sinPoly(x: number): number {
    const x2 = x * x;
    return x * (1 - x2 * (S3 - x2 * (S5 - x2 * (S7 - x2 * (S9 - x2 * (S11 - x2 * (S13 - x2 * (S15 - x2 * S17))))))));
}

/** cos(x) for |x| ≤ π/4. */
function cosPoly(x: number): number {
    const x2 = x * x;
    return 1 - x2 * (C2 - x2 * (C4 - x2 * (C6 - x2 * (C8 - x2 * (C10 - x2 * (C12 - x2 * (C14 - x2 * C16)))))));
}

/** Wrap any integer to [0, YAW_UNITS). */
export function wrapYawUnits(units: number): number {
    return ((Math.trunc(units) % YAW_UNITS) + YAW_UNITS) % YAW_UNITS;
}

/** Nearest yaw unit for an angle in radians (any range). */
export function yawUnitsFromRadians(rad: number): number {
    if (!Number.isFinite(rad)) return 0;
    return wrapYawUnits(Math.round(rad / RAD_PER_UNIT));
}

/** Nearest yaw unit for an angle in degrees (whole and 1/16° angles are exact). */
export function yawUnitsFromDegrees(deg: number): number {
    if (!Number.isFinite(deg)) return 0;
    return wrapYawUnits(Math.round((deg / 360) * YAW_UNITS));
}

/** Yaw units back to radians in [0, 2π). */
export function radiansFromYawUnits(units: number): number {
    return wrapYawUnits(units) * RAD_PER_UNIT;
}

/**
 * [sin, cos] of `units · 2π / YAW_UNITS`, bit-identical on every engine.
 * Exact at the quarter turns (0, ±1).
 */
export function yawSinCos(units: number): [number, number] {
    const u = wrapYawUnits(units);
    const quadrant = Math.floor(u / QUARTER);
    const k = u - quadrant * QUARTER; // 0 … QUARTER-1
    let s: number;
    let c: number;
    if (k <= OCTANT) {
        const x = k * RAD_PER_UNIT;
        s = sinPoly(x);
        c = cosPoly(x);
    } else {
        // sin(x) = cos(π/2 − x), cos(x) = sin(π/2 − x), with π/2 − x ≤ π/4.
        const y = (QUARTER - k) * RAD_PER_UNIT;
        s = cosPoly(y);
        c = sinPoly(y);
    }
    switch (quadrant) {
        case 0: return [s, c];
        case 1: return [c, -s];
        case 2: return [-s, -c];
        default: return [-c, s];
    }
}
