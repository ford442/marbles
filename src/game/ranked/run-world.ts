/**
 * The world a ranked run is simulated in, built identically in the browser
 * and in the server verifier: the level's real zone code through
 * `buildHeadlessLevel` (Filament stubbed, Math.random seeded), plus the run
 * marble spawned exactly the way `MarbleRegistry._createMarbleBody` does.
 *
 * `worldFingerprint` hashes every collider (shape, including trimesh and
 * convex-hull geometry, pose, surface, sensor, body type) in arena order. The browser records it in the input track and
 * the verifier compares it with its own build, so a client whose engine built
 * different geometry (e.g. a last-ulp `Math.sin` difference outside V8) is
 * rejected with a precise reason instead of a vague divergence.
 */
import RAPIER from '@dimforge/rapier3d-compat';
import { buildHeadlessLevel, type HeadlessLevel, type HeadlessMarble } from '../headless/headless-level.js';
import { SPAWN_SLOTS } from '../../marbles/selection.js';
import type { MarbleInfo } from '../../marbles/catalog-format.js';
import { JS_SIM_KERNELS, type SimKernels } from '../../wasm-bridge.js';
import type { RuntimeLevel } from '../../types/map.ts';
import type { Vec3 } from '../../types/geometry.ts';

/** Physical fields of a catalog marble the run uses. */
export type RunMarbleInfo = Pick<MarbleInfo, 'id'> & Partial<Pick<MarbleInfo,
    'radius' | 'density' | 'friction' | 'restitution' | 'gravityScale' | 'linearDamping' | 'angularDamping'>>;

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
export type RunHost = HeadlessLevel & {
    checkpoints: RunCheckpoint[];
    dynamicObjects: Array<{ rigidBody: RAPIER.RigidBody }>;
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

/** Spawn position for the player slot (createMarbles: slot 0, big marbles start higher). */
export function runSpawnPosition(spawn: Vec3, radius: number): Vec3 {
    const slot = SPAWN_SLOTS[0] ?? { x: 0, y: 0, z: 0 };
    return { x: spawn.x + slot.x, y: spawn.y + slot.y + Math.max(0, radius - 0.5), z: spawn.z + slot.z };
}

/**
 * Create the run marble with the same descriptor as the game's player marble
 * (MarbleRegistry._createMarbleBody: CCD on, never sleeps, catalog damping /
 * gravity scale, restitution default 0.5, density only when truthy).
 */
export function spawnRunMarble(host: HeadlessLevel, info: RunMarbleInfo, spawn: Vec3): RunMarble {
    const radius = info.radius || 0.5;
    const pos = runSpawnPosition(spawn, radius);
    const desc = RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(pos.x, pos.y, pos.z)
        .setCanSleep(false)
        .setCcdEnabled(true);
    if (info.gravityScale !== undefined) desc.setGravityScale(info.gravityScale);
    if (info.linearDamping !== undefined) desc.setLinearDamping(info.linearDamping);
    if (info.angularDamping !== undefined) desc.setAngularDamping(info.angularDamping);
    const rigidBody = host.world.createRigidBody(desc);
    const colliderDesc = RAPIER.ColliderDesc.ball(radius)
        .setRestitution(info.restitution !== undefined ? info.restitution : 0.5);
    if (info.density) colliderDesc.setDensity(info.density);
    if (info.friction !== undefined) colliderDesc.setFriction(info.friction);
    const collider = host.world.createCollider(colliderDesc, rigidBody);
    const marble: RunMarble = { rigidBody, collider, initialPos: { ...pos }, respawnPos: { ...pos }, radius, info };
    host.marbles.push(marble);
    host.playerMarble = marble;
    return marble;
}

// ── Fingerprint ───────────────────────────────────────────────────────────────

const scratch = new DataView(new ArrayBuffer(8));

/** Two independent 32-bit FNV-1a lanes over the float64 bit patterns. */
class Fingerprint {
    a = 0x811c9dc5;
    b = 0x01000193 ^ 0x5bd1e995;

    byte(v: number): void {
        this.a = Math.imul(this.a ^ v, 0x01000193) >>> 0;
        const b = Math.imul(this.b ^ v, 0x5bd1e995) >>> 0;
        this.b = (b ^ (b >>> 15)) >>> 0;
    }

    num(v: number): void {
        scratch.setFloat64(0, Object.is(v, -0) ? 0 : v, true);
        for (let i = 0; i < 8; i++) this.byte(scratch.getUint8(i));
    }

    /** Length, then every element (float32 vertices / uint32 indices widen exactly to float64). */
    floats(values: ArrayLike<number>): void {
        this.num(values.length);
        for (let i = 0; i < values.length; i++) this.num(values[i] as number);
    }

    vec(v: { x: number; y: number; z: number }): void {
        this.num(v.x);
        this.num(v.y);
        this.num(v.z);
    }
}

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
