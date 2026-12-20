/**
 * The level rules applied to every marble after each step: the grounded probe
 * the jump uses, goal volumes and checkpoint boxes.
 */
import { GROUND_PROBE } from './tuning.ts';
import type { GoalRange, SimBody, SimCheckpoint, SimQueries, Vec3 } from './types.ts';

const DOWN: Vec3 = Object.freeze({ x: 0, y: -1, z: 0 });
const UP: Vec3 = Object.freeze({ x: 0, y: 1, z: 0 });

/** Strictly inside a goal range on every axis. */
export function insideGoal(range: GoalRange, p: Vec3): boolean {
    return p.x > range.x[0] && p.x < range.x[1] && p.y > range.y[0] && p.y < range.y[1] && p.z > range.z[0] && p.z < range.z[1];
}

/** A sphere of `radius` at `p` overlaps the checkpoint box. */
export function touchesCheckpoint(cp: SimCheckpoint, p: Vec3, radius: number): boolean {
    return p.x + radius > cp.pos.x - cp.halfExtents.x && p.x - radius < cp.pos.x + cp.halfExtents.x
        && p.z + radius > cp.pos.z - cp.halfExtents.z && p.z - radius < cp.pos.z + cp.halfExtents.z
        && p.y + radius > cp.pos.y - cp.halfExtents.y && p.y - radius < cp.pos.y + cp.halfExtents.y;
}

/**
 * A ray from the centre along gravity (up for a negative gravity scale) hits
 * solid geometry within radius + GROUND_PROBE. It excludes the marble's own
 * collider, which a solid ray from inside would hit at toi 0.
 */
export function isGrounded(
    queries: SimQueries,
    body: Pick<SimBody, 'handle' | 'translation' | 'gravityScale'>,
    radius: number,
): boolean {
    const dir = body.gravityScale() < 0 ? UP : DOWN;
    const hit = queries.castRay(body.translation(), dir, radius + GROUND_PROBE, { excludeBody: body, excludeSensors: true });
    return Boolean(hit);
}

export function isFiniteVec(v: Vec3): boolean {
    return Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
}
