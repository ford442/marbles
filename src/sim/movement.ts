/**
 * Held-key movement: aim-relative impulses, once per fixed step. The live
 * game, ranked runs, the verifier, the level harness and Party Race all push
 * marbles through `applyMovement` / `movementImpulse`.
 *
 * Movement models (level `movementModel`):
 *  1 (default, legacy): a flat impulse, so acceleration ∝ 1/mass — light
 *    marbles accelerate much harder than heavy ones.
 *  2: the impulse is scaled by mass / REFERENCE_MASS, giving every marble the
 *    reference marble's acceleration. For the reference marble (classic_red,
 *    what recorded `solution`s replay with) models 1 and 2 are identical, so
 *    opting a map into model 2 never invalidates its solution.
 */
import { yawSinCos } from './det-trig.ts';
import { KEY_BACK, KEY_FORWARD, KEY_LEFT, KEY_RIGHT } from './command.ts';
import { BASE_MOVE_IMPULSE, REFERENCE_MASS } from './tuning.ts';
import type { SimBody } from './types.ts';

/** Impulse magnitude per 1/60 s step for a held movement key. */
export function moveImpulsePerStep(movementModel: number | null | undefined, mass: number): number {
    if (movementModel === 2 && Number.isFinite(mass) && mass > 0) {
        return BASE_MOVE_IMPULSE * (mass / REFERENCE_MASS);
    }
    return BASE_MOVE_IMPULSE;
}

/**
 * The horizontal impulse held `keys` push with at aim `yaw` (units) and
 * magnitude `k` per key. Forward is (sin, cos); "right" is yaw − 90° =
 * (−cos, sin), and the left key pushes along it, the right key against it.
 * The keys are summed into one impulse (the order of the sums is part of the
 * ranked format: it fixes the float rounding).
 */
export function movementImpulse(keys: number, yaw: number, k: number): { x: number; z: number } {
    const [s, c] = yawSinCos(yaw);
    let x = 0;
    let z = 0;
    if (keys & KEY_FORWARD) { x += s * k; z += c * k; }
    if (keys & KEY_BACK) { x -= s * k; z -= c * k; }
    if (keys & KEY_LEFT) { x -= c * k; z += s * k; }
    if (keys & KEY_RIGHT) { x += c * k; z -= s * k; }
    return { x, z };
}

/**
 * Apply one step of held-key movement to `body`. `scale` is the step length
 * in 1/60 s (1 at the sim rate) and `boost` a power-up multiplier; both are
 * exactly 1 in ranked runs, so they never move a recorded run's bits.
 * Returns whether an impulse was applied.
 */
export function applyMovement(
    body: Pick<SimBody, 'mass' | 'applyImpulse'>,
    keys: number,
    yaw: number,
    movementModel: number | null | undefined,
    scale = 1,
    boost = 1,
): boolean {
    if (!keys) return false;
    const k = moveImpulsePerStep(movementModel, body.mass()) * scale * boost;
    const { x, z } = movementImpulse(keys, yaw, k);
    if (x === 0 && z === 0) return false;
    body.applyImpulse({ x, y: 0, z }, true);
    return true;
}
