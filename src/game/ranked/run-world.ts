/**
 * The world a ranked run is simulated in, built identically in the browser
 * and in the server verifier: the level's real zone code through
 * `buildHeadlessLevel` (Filament stubbed, Math.random seeded), plus the run
 * marble spawned like every marble (`marbleBodySpec`, src/sim/spawn.ts).
 *
 * `worldFingerprint` hashes every collider (shape, including trimesh and
 * convex-hull geometry, pose, surface, sensor, body type) in arena order. The browser records it in the input track and
 * the verifier compares it with its own build, so a client whose engine built
 * different geometry (e.g. a last-ulp `Math.sin` difference outside V8) is
 * rejected with a precise reason instead of a vague divergence.
 */
import RAPIER from '@dimforge/rapier3d-compat';
import { buildHeadlessLevel, type HeadlessLevel, type HeadlessMarble } from '../headless/headless-level.js';
import { headlessSimEnvironment, type HeadlessSimHost } from '../headless/sim-environment.ts';
import { createMarbleBody, marbleBodySpec, spawnPosition, type SimMarbleInfo } from '../../sim/spawn.ts';
import { Fingerprint } from '../../sim/hash.ts';
import { createSim, type Sim } from '../../sim/sim.ts';
import { JS_SIM_KERNELS, type SimKernels } from '../../wasm-bridge.js';
import type { RuntimeLevel } from '../../types/map.ts';
import type { Vec3 } from '../../types/geometry.ts';

/** Physical fields of a catalog marble the run uses. */
export type RunMarbleInfo = SimMarbleInfo & { id: string };

export interface RunMarble extends HeadlessMarble {
    collider: RAPIER.Collider;
    info: RunMarbleInfo;
}

/** A checkpoint as checkpoint zones push it (zones/methods/interactive-creation.ts). */
export interface RunCheckpoint {
    pos: Vec3;
    halfExtents: Vec3;
}

/** The headless level a run steps, plus the state lists it reads (mirrored by bindGameState). */
export type RunHost = HeadlessSimHost & {
    simKernels?: SimKernels | null;
};

export interface RunWorld {
    host: RunHost;
    marble: RunMarble;
    /** worldFingerprint() taken after the build, before the marble spawned. */
    worldHash: [number, number];
    /** The kernels pinned for the whole run (recorded in the input track). */
    kernels: SimKernels;
}

/** Spawn position for the player slot (slot 0; big marbles start higher). */
export function runSpawnPosition(spawn: Vec3, radius: number): Vec3 {
    return spawnPosition(spawn, 0, radius);
}

/** Create the run marble exactly as the game creates its player marble. */
export function spawnRunMarble(host: HeadlessLevel, info: RunMarbleInfo, spawn: Vec3): RunMarble {
    const spec = marbleBodySpec(info, runSpawnPosition(spawn, info.radius || 0.5));
    const { rigidBody, collider } = createMarbleBody(RAPIER, host.world, spec);
    const pos = spec.translation;
    const marble: RunMarble = { rigidBody, collider, initialPos: { ...pos }, respawnPos: { ...pos }, radius: spec.radius, info };
    host.marbles.push(marble);
    host.playerMarble = marble;
    return marble;
}

// ── Fingerprint ──────────────────────────────────────────────────────────────

/** Hash every collider of `world` in arena order (see module comment). */
export function worldFingerprint(world: RAPIER.World): [number, number] {
    const h = new Fingerprint();
    world.colliders.forEach((c: RAPIER.Collider) => {
        h.num(c.handle);
        const shape = c.shape;
        h.num(shape.type);
        if (shape.type === RAPIER.ShapeType.Cuboid) h.vec((shape as RAPIER.Cuboid).halfExtents);
        else if (shape.type === RAPIER.ShapeType.Ball) h.num((shape as RAPIER.Ball).radius);
        else if (shape.type === RAPIER.ShapeType.Cylinder || shape.type === RAPIER.ShapeType.Cone) {
            const s = shape as RAPIER.Cylinder;
            h.num(s.halfHeight);
            h.num(s.radius);
        } else if (shape.type === RAPIER.ShapeType.Capsule) {
            const s = shape as RAPIER.Capsule;
            h.num(s.halfHeight);
            h.num(s.radius);
        } else if (shape.type === RAPIER.ShapeType.TriMesh) {
            // Model zones (baked colliders): the geometry and the edge flags.
            const s = shape as RAPIER.TriMesh;
            h.floats(s.vertices);
            h.floats(s.indices);
            h.num(s.flags ?? 0);
        } else if (shape.type === RAPIER.ShapeType.ConvexPolyhedron) {
            const s = shape as RAPIER.ConvexPolyhedron;
            h.floats(s.vertices);
            if (s.indices) h.floats(s.indices);
        }
        h.vec(c.translation());
        const q = c.rotation();
        h.num(q.x);
        h.num(q.y);
        h.num(q.z);
        h.num(q.w);
        h.num(c.friction());
        h.num(c.restitution());
        h.num(c.isSensor() ? 1 : 0);
        h.num(c.parent()?.bodyType() ?? -1);
    });
    return [h.a, h.b];
}

export function fingerprintsEqual(a: readonly [number, number], b: readonly [number, number]): boolean {
    return a[0] === b[0] && a[1] === b[1];
}

/**
 * Build the level and spawn the run marble (the browser and the verifier both
 * call this). `kernels` is pinned on the host for every magnet / rail step;
 * the browser passes `getSimKernels()` once WASM has settled, the verifier the
 * backend the track records.
 */
export async function buildRunWorld(level: RuntimeLevel, info: RunMarbleInfo, kernels: SimKernels = JS_SIM_KERNELS): Promise<RunWorld> {
    const host = await buildHeadlessLevel(level) as RunHost;
    host.simKernels = kernels;
    const worldHash = worldFingerprint(host.world);
    const marble = spawnRunMarble(host, info, level.spawn);
    return { host, marble, worldHash, kernels };
}

/** Longest run the verifier will replay (15 min at 60 Hz). */
export const MAX_RUN_STEPS = 60 * 60 * 15;

/**
 * The sim a ranked run steps: the run world, its marble as player 0, the
 * step cap. The browser (ranked-run.ts), the verifier, the editor's publish
 * check and the daily-course generator all replay tracks through this.
 */
export function createRunSim(world: RunWorld, level: RuntimeLevel): Sim {
    return createSim({
        rapier: RAPIER,
        level,
        env: headlessSimEnvironment(world.host),
        players: [{ marble: world.marble, radius: world.marble.radius }],
        kernels: world.kernels,
        maxSteps: MAX_RUN_STEPS,
    });
}
