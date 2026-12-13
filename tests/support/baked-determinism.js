/**
 * Baked model colliders through every physics path the game has.
 *
 * The scene is neon_showcase's model zone with its shipped `bakedCollider`
 * (a FIX_INTERNAL_EDGES trimesh), plus the same GLB baked as a convex hull
 * (`collider: "convexHull"`, JS weld) so a ConvexPolyhedron crosses the
 * worker wire too. Reference marbles roll on both under IEEE-exact inputs.
 *
 * It runs on:
 *   - main:     PhysicsWorld + MainThreadPhysicsBackend (normal play)
 *   - worker:   WorkerPhysicsBackend → serialized descs → createWorkerSim
 *   - verifier: buildHeadlessLevel + advanceSimStep, the world the server
 *               verifier and ranked runs step (server/verify-run.ts)
 * Colliders come from `createBakedColliders` on the first two and from the
 * real zone code (`createModelZone`) on the third.
 */
import fs from 'node:fs';
import RAPIER from '@dimforge/rapier3d-compat';
import { createBakedColliders } from '../../src/assets/baked-collider.ts';
import { bakeModelCollider } from '../../src/mesh-tools/bake.ts';
import { buildHeadlessLevel, advanceSimStep, REFERENCE_MARBLE } from '../../src/game/headless/headless-level.js';
import { mapToRuntimeLevel } from '../../src/levels/map-normalize.js';
import { createMainHarness, createWorkerHarness, bodyStateBytes, sha256Hex } from './physics-determinism.js';

export const BAKED_STEPS = 600;
export const BAKED_HZ = 60; // the verifier steps at DEFAULT_FIXED_STEP (60 Hz)

const MAP_URL = new URL('../../assets/maps/neon_showcase.json', import.meta.url);
const GLB_URL = new URL('../../assets/tracks/neon_showcase.glb', import.meta.url);

/** The two model zones of the scene (normalized, as the zone code receives them). */
export async function bakedZones() {
    const map = JSON.parse(fs.readFileSync(MAP_URL, 'utf8'));
    const model = mapToRuntimeLevel(map, 'json').zones.find((z) => z.type === 'model');
    if (!model?.bakedCollider) throw new Error('neon_showcase has no bakedCollider: run level:lab --bake --write');
    const hullZone = { ...model, pos: { x: 14, y: 0, z: 0 }, collider: 'convexHull' };
    const res = await bakeModelCollider(new Uint8Array(fs.readFileSync(GLB_URL)), hullZone, null);
    hullZone.bakedCollider = res.bake;
    return [model, hullZone];
}

/** Marble start points: on the ramp top, mid-ramp, and on the hull block. */
const MARBLE_STARTS = [
    { x: 0, y: 7.5, z: 2 }, { x: 1.5, y: 7.5, z: 3 }, { x: -1.5, y: 6.5, z: 10 }, { x: 14, y: 5, z: -10 }, { x: 15, y: 5, z: 0 },
];

function spawnMarble(world, pos) {
    const body = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
            .setTranslation(pos.x, pos.y, pos.z)
            .setLinearDamping(REFERENCE_MARBLE.linearDamping)
            .setAngularDamping(REFERENCE_MARBLE.angularDamping)
            .setCanSleep(false)
            .setCcdEnabled(true),
    );
    world.createCollider(
        RAPIER.ColliderDesc.ball(REFERENCE_MARBLE.radius)
            .setFriction(REFERENCE_MARBLE.friction)
            .setRestitution(REFERENCE_MARBLE.restitution)
            .setDensity(REFERENCE_MARBLE.density),
        body,
    );
    return body;
}

/** Step `s`'s inputs (exact arithmetic only): steering and a periodic hop. */
function applyInputs(s, marbles) {
    for (let i = 0; i < marbles.length; i++) {
        const m = marbles[i];
        const sideways = ((s + i * 37) % 120) < 60 ? 0.04 : -0.04;
        m.applyImpulse({ x: sideways, y: 0, z: i % 2 === 0 ? 0.06 : 0.02 }, true);
        if ((s + i * 11) % 150 === 0) m.applyImpulse({ x: 0, y: 1.2, z: 0 }, true);
    }
}

async function record(stepFn, rapierWorld, marbles, steps, snapshots) {
    const states = [];
    const snaps = [];
    /** Shape types the marbles touched (TriMesh / ConvexPolyhedron): the scene must exercise both. */
    const touched = new Set();
    /** Positions after 1 s: every marble is still on a baked collider then (the scene has no floor). */
    let early = [];
    for (let s = 0; s < steps; s++) {
        if (s === 60) early = marbles.map((m) => world0(rapierWorld, m));
        applyInputs(s, marbles);
        stepFn();
        const world = rapierWorld();
        states.push(await sha256Hex(bodyStateBytes(world)));
        if (snapshots) snaps.push(await sha256Hex(world.takeSnapshot()));
        world.forEachCollider((c) => {
            const t = c.shape.type;
            if ((t === RAPIER.ShapeType.TriMesh || t === RAPIER.ShapeType.ConvexPolyhedron) && !touched.has(t)) {
                world.contactPairsWith(c, () => { touched.add(t); });
            }
        });
    }
    const digest = await sha256Hex(new TextEncoder().encode(states.join('')));
    return { states, snaps, digest, touched, early };
}

/** A marble's position read from the simulated world (the worker proxy lags a frame). */
function world0(rapierWorld, m) {
    const body = rapierWorld().getRigidBody(m.handle);
    return { ...body.translation() };
}

/**
 * Run the scene on one path.
 * @param {'main' | 'worker' | 'verifier'} path
 * @param {{ steps?: number }} [options]
 */
export async function runBakedScenario(path, { steps = BAKED_STEPS } = {}) {
    await RAPIER.init();
    const zones = await bakedZones();
    if (path === 'verifier') {
        const game = await buildHeadlessLevel({ zones });
        const marbles = MARBLE_STARTS.map((p) => spawnMarble(game.world, p));
        return record(() => advanceSimStep(game), () => game.world, marbles, steps, false);
    }
    const h = path === 'main' ? createMainHarness({ hz: BAKED_HZ }) : await createWorkerHarness({ hz: BAKED_HZ });
    for (const zone of zones) {
        createBakedColliders(h.world, zone.bakedCollider, zone.pos, { friction: zone.friction ?? 0.5, rotY: zone.rotY ?? 0 });
    }
    const marbles = MARBLE_STARTS.map((p) => spawnMarble(h.world, p));
    await h.commit();
    return record(() => h.step(), () => h.rapierWorld(), marbles, steps, true);
}
