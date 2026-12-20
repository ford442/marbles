/**
 * The ground jump: a charged Δv along gravity, applied on the step the jump is
 * released if the marble is grounded then (rules.ts `isGrounded`). Wall
 * launches and the double jump are abilities (src/abilities/), not yet sim
 * commands.
 */
import { applyVelocityChange } from './body.ts';
import { JUMP_DV_MAX, JUMP_DV_MIN } from './tuning.ts';
import type { SimBody } from './types.ts';

/** Δv (m/s) of a ground jump released with `charge` in [0, 1]. */
export function groundJumpDv(charge: number): number {
    return JUMP_DV_MIN + charge * (JUMP_DV_MAX - JUMP_DV_MIN);
}

/**
 * Jump `body` off the ground with `charge` in [0, 1]. `boost` is the jump
 * power-up multiplier (exactly 1 in ranked runs).
 */
export function applyGroundJump(body: Pick<SimBody, 'mass' | 'applyImpulse' | 'gravityScale'>, charge: number, boost = 1): void {
    const dv = groundJumpDv(charge) * boost;
    const gravityDir = body.gravityScale() < 0 ? -1 : 1;
    applyVelocityChange(body, { x: 0, y: dv * gravityDir, z: 0 });
}
