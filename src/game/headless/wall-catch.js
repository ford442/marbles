// @ts-check
/**
 * Wall-catch measurement for model-zone colliders (`level:lab --catch`,
 * tests/test_model_collider_acceptance.js, scripts/bench-model-colliders.mjs).
 *
 * A *catch* is the "random bump on smooth track" symptom: on a trimesh, a
 * marble touching a flat region (every triangle near the contact point is
 * coplanar) gets a contact normal that is not that region's face normal.
 * That happens when Rapier resolves the contact against an internal edge or
 * vertex between two coplanar triangles. A real wall impact, or the rim of
 * a wall (a convex edge, where the triangles are not coplanar), never counts.
 * Consecutive catch steps are one event.
 *
 * The driver is a weaving autopilot: it heads for the goal while swerving
 * from side to side, so it rolls across triangle seams and into the walls.
 * At the goal, after a fall or when stuck, it respawns, until `seconds` of
 * simulated time have passed.
 */
import RAPIER from '@dimforge/rapier3d-compat';
import { spawnReferenceMarble, advanceSimStep, inGoalRange, KILL_PLANE_Y } from './headless-level.js';
import { MOVE_IMPULSE_PER_STEP } from './level-checks.js';
import { DEFAULT_FIXED_STEP } from '../systems/fixed-step-clock.ts';

/** @typedef {import('./headless-level.js').HeadlessLevel} HeadlessLevel */
/** @typedef {import('../../types/map.ts').RuntimeLevel} RuntimeLevel */

/** A contact normal further than this from the face normal is a catch. */
export const CATCH_NORMAL_DEG = 5;
/** Triangles within this angle of each other count as one flat region. */
export const COPLANAR_DEG = 2;
/** Triangles within this distance of the contact point are "near" it. */
export const NEAR_DIST = 0.02;

/**
 * World-space triangles of a trimesh collider (positions + unit face normals).
 * @param {RAPIER.Collider} collider
 */
export function colliderTriangles(collider) {
    const shape = /** @type {RAPIER.TriMesh} */ (collider.shape);
    const t = collider.translation();
    const q = collider.rotation();
    const v = shape.vertices;
    const idx = shape.indices;
    const count = idx.length / 3;
    const pts = new Float64Array(count * 9);
    const normals = new Float64Array(count * 3);
    /** @param {number} i */
    const world = (i) => {
        const x = v[i * 3] ?? 0; const y = v[i * 3 + 1] ?? 0; const z = v[i * 3 + 2] ?? 0;
        // Rotate by q (q * p * q^-1), then translate.
        const ix = q.w * x + q.y * z - q.z * y;
        const iy = q.w * y + q.z * x - q.x * z;
        const iz = q.w * z + q.x * y - q.y * x;
        const iw = -q.x * x - q.y * y - q.z * z;
        return [
            ix * q.w + iw * -q.x + iy * -q.z - iz * -q.y + t.x,
            iy * q.w + iw * -q.y + iz * -q.x - ix * -q.z + t.y,
            iz * q.w + iw * -q.z + ix * -q.y - iy * -q.x + t.z,
        ];
    };
    for (let k = 0; k < count; k++) {
        const a = world(idx[k * 3] ?? 0);
        const b = world(idx[k * 3 + 1] ?? 0);
        const c = world(idx[k * 3 + 2] ?? 0);
        pts.set([...a, ...b, ...c], k * 9);
        const ux = (b[0] ?? 0) - (a[0] ?? 0); const uy = (b[1] ?? 0) - (a[1] ?? 0); const uz = (b[2] ?? 0) - (a[2] ?? 0);
        const wx = (c[0] ?? 0) - (a[0] ?? 0); const wy = (c[1] ?? 0) - (a[1] ?? 0); const wz = (c[2] ?? 0) - (a[2] ?? 0);
        const nx = uy * wz - uz * wy; const ny = uz * wx - ux * wz; const nz = ux * wy - uy * wx;
        const len = Math.hypot(nx, ny, nz) || 1;
        normals.set([nx / len, ny / len, nz / len], k * 3);
    }
    return { pts, normals, count };
}

/**
 * Closest point to p on triangle k (Ericson, Real-Time Collision Detection 5.1.5).
 * @param {Float64Array} pts @param {number} k @param {number[]} p
 * @returns {number[]}
 */
function closestOnTriangle(pts, k, p) {
    const o = k * 9;
    const a = [pts[o] ?? 0, pts[o + 1] ?? 0, pts[o + 2] ?? 0];
    const b = [pts[o + 3] ?? 0, pts[o + 4] ?? 0, pts[o + 5] ?? 0];
    const c = [pts[o + 6] ?? 0, pts[o + 7] ?? 0, pts[o + 8] ?? 0];
    /** @param {number[]} u @param {number[]} w */
    const sub = (u, w) => [(u[0] ?? 0) - (w[0] ?? 0), (u[1] ?? 0) - (w[1] ?? 0), (u[2] ?? 0) - (w[2] ?? 0)];
    /** @param {number[]} u @param {number[]} w */
    const dot = (u, w) => (u[0] ?? 0) * (w[0] ?? 0) + (u[1] ?? 0) * (w[1] ?? 0) + (u[2] ?? 0) * (w[2] ?? 0);
    /** @param {number[]} u @param {number[]} w @param {number} s */
    const add = (u, w, s) => [(u[0] ?? 0) + (w[0] ?? 0) * s, (u[1] ?? 0) + (w[1] ?? 0) * s, (u[2] ?? 0) + (w[2] ?? 0) * s];
    const ab = sub(b, a); const ac = sub(c, a); const ap = sub(p, a);
    const d1 = dot(ab, ap); const d2 = dot(ac, ap);
    if (d1 <= 0 && d2 <= 0) return a;
    const bp = sub(p, b); const d3 = dot(ab, bp); const d4 = dot(ac, bp);
    if (d3 >= 0 && d4 <= d3) return b;
    const vc = d1 * d4 - d3 * d2;
    if (vc <= 0 && d1 >= 0 && d3 <= 0) return add(a, ab, d1 / (d1 - d3));
    const cp = sub(p, c); const d5 = dot(ab, cp); const d6 = dot(ac, cp);
    if (d6 >= 0 && d5 <= d6) return c;
    const vb = d5 * d2 - d1 * d6;
    if (vb <= 0 && d2 >= 0 && d6 <= 0) return add(a, ac, d2 / (d2 - d6));
    const va = d3 * d6 - d5 * d4;
    if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) return add(b, sub(c, b), (d4 - d3) / ((d4 - d3) + (d5 - d6)));
    const denom = 1 / (va + vb + vc);
    return add(add(a, ab, vb * denom), ac, vc * denom);
}

/** @param {Float64Array} pts @param {number} k @param {number[]} p */
function pointTriangleDist2(pts, k, p) {
    const q = closestOnTriangle(pts, k, p);
    const dx = (p[0] ?? 0) - (q[0] ?? 0); const dy = (p[1] ?? 0) - (q[1] ?? 0); const dz = (p[2] ?? 0) - (q[2] ?? 0);
    return dx * dx + dy * dy + dz * dz;
}

/**
 * @typedef {object} CatchReport
 * @property {number} events catch events (runs of consecutive catch steps)
 * @property {number} catchSteps steps with at least one catch contact
 * @property {number} contactSteps steps with the marble touching a model trimesh
 * @property {number} steps simulated steps
 * @property {number} runs marble lives (respawns + 1)
 * @property {number} goals runs that reached a goal
 * @property {number} stepMs mean wall-clock time of one advanceSimStep, in ms
 * @property {number} worstDeg largest normal error seen on a flat region, in degrees
 */

/**
 * Drive the reference marble over `game` for `seconds` and count catches on
 * every trimesh collider (`colliders`, default: all of them).
 * @param {HeadlessLevel} game
 * @param {RuntimeLevel} level
 * @param {{ seconds?: number, weave?: number, colliders?: RAPIER.Collider[] }} [options]
 * @returns {CatchReport}
 */
export function measureWallCatches(game, level, { seconds = 60, weave = 2.4, colliders } = {}) {
    /** @type {RAPIER.Collider[]} */
    const tracks = colliders ?? [];
    if (!colliders) game.world.forEachCollider((c) => { if (c.shape.type === RAPIER.ShapeType.TriMesh) tracks.push(c); });
    const surfaces = new Map(tracks.map((c) => [c.handle, colliderTriangles(c)]));

    const marble = spawnReferenceMarble(game, level.spawn);
    const rb = marble.rigidBody;
    const ball = rb.collider(0);
    const goals = level.goals || [];
    const g = goals[0]?.range;
    const goal = g ? { x: (g.x[0] + g.x[1]) / 2, z: (g.z[0] + g.z[1]) / 2 } : { x: level.spawn.x, z: level.spawn.z + 50 };

    const cosCatch = Math.cos((CATCH_NORMAL_DEG * Math.PI) / 180);
    const cosFlat = Math.cos((COPLANAR_DEG * Math.PI) / 180);
    const total = Math.round(seconds / DEFAULT_FIXED_STEP);
    const report = { events: 0, catchSteps: 0, contactSteps: 0, steps: 0, runs: 1, goals: 0, stepMs: 0, worstDeg: 0 };
    let lifeSteps = 0;
    let bestDist = Infinity;
    let sinceProgress = 0;
    let prevCatch = false;
    let elapsed = 0;

    const respawn = () => {
        rb.setTranslation(level.spawn, true);
        rb.setLinvel({ x: 0, y: 0, z: 0 }, true);
        rb.setAngvel({ x: 0, y: 0, z: 0 }, true);
        lifeSteps = 0;
        bestDist = Infinity;
        sinceProgress = 0;
        report.runs++;
    };

    for (let s = 0; s < total; s++) {
        // Steer: toward the goal, swerving sideways (perpendicular) with a 3 s period.
        const p = rb.translation();
        const v = rb.linvel();
        const dx = goal.x - p.x;
        const dz = goal.z - p.z;
        const dist = Math.hypot(dx, dz) || 1;
        const side = Math.sin((lifeSteps * DEFAULT_FIXED_STEP * 2 * Math.PI) / 3) * weave;
        const tx = dx / dist * 6 + (-dz / dist) * side * 2 - v.x;
        const tz = dz / dist * 6 + (dx / dist) * side * 2 - v.z;
        const tl = Math.hypot(tx, tz);
        if (tl > 0.6) rb.applyImpulse({ x: (tx / tl) * MOVE_IMPULSE_PER_STEP, y: 0, z: (tz / tl) * MOVE_IMPULSE_PER_STEP }, true);

        const t0 = performance.now();
        advanceSimStep(game);
        elapsed += performance.now() - t0;
        report.steps++;
        lifeSteps++;

        // Classify this step's contacts with the model trimeshes.
        let touching = false;
        let caught = false;
        const centre = rb.translation();
        for (const track of tracks) {
            const surf = surfaces.get(track.handle);
            if (!surf || !ball) continue;
            game.world.contactPair(ball, track, (m, flipped) => {
                // Solver contacts are cleared after the step: use the
                // manifold's contact points (touching or within 5 mm).
                let near = false;
                for (let i = 0; i < m.numContacts(); i++) if (m.contactDist(i) <= 0.005) near = true;
                if (!near) return;
                touching = true;
                const n = m.normal();
                // Outward surface normal (track → marble).
                const sgn = flipped ? 1 : -1;
                const ox = n.x * sgn; const oy = n.y * sgn; const oz = n.z * sgn;
                const tri = flipped ? m.subshape1() : m.subshape2();
                if (tri < 0 || tri >= surf.count) return;
                const fn = [surf.normals[tri * 3] ?? 0, surf.normals[tri * 3 + 1] ?? 0, surf.normals[tri * 3 + 2] ?? 0];
                const cos = Math.abs(ox * (fn[0] ?? 0) + oy * (fn[1] ?? 0) + oz * (fn[2] ?? 0));
                if (cos >= cosCatch) return;
                // Off the face normal: a catch only if the contact sits on a flat
                // region. A sphere touches a triangle at the triangle's closest
                // point to its centre; if that point is on an edge shared with a
                // non-coplanar triangle (a wall rim, the ramp's end lip), the
                // tilted normal is legitimate.
                const cp = closestOnTriangle(surf.pts, tri, [centre.x, centre.y, centre.z]);
                for (let k = 0; k < surf.count; k++) {
                    if (pointTriangleDist2(surf.pts, k, cp) > NEAR_DIST * NEAR_DIST) continue;
                    const c2 = Math.abs((surf.normals[k * 3] ?? 0) * (fn[0] ?? 0) + (surf.normals[k * 3 + 1] ?? 0) * (fn[1] ?? 0) + (surf.normals[k * 3 + 2] ?? 0) * (fn[2] ?? 0));
                    if (c2 < cosFlat) return; // a real edge (wall rim, floor/wall junction)
                }
                caught = true;
                report.worstDeg = Math.max(report.worstDeg, (Math.acos(Math.min(1, cos)) * 180) / Math.PI);
            });
        }
        if (touching) report.contactSteps++;
        if (caught) {
            report.catchSteps++;
            if (!prevCatch) report.events++;
        }
        prevCatch = caught;

        const q = rb.translation();
        if (goals.some((gl) => inGoalRange(gl, q))) {
            report.goals++;
            respawn();
            continue;
        }
        const d = Math.hypot(goal.x - q.x, goal.z - q.z);
        if (d < bestDist - 0.5) { bestDist = d; sinceProgress = 0; } else sinceProgress++;
        if (q.y < KILL_PLANE_Y || !Number.isFinite(q.y) || sinceProgress > 20 / DEFAULT_FIXED_STEP) respawn();
    }
    report.stepMs = elapsed / Math.max(1, report.steps);
    return report;
}
