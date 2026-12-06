/**
 * Level Format v2 primitives (src/zone-setup/primitives.ts): the type list
 * agrees everywhere it is spelled out, the pure compile step produces the
 * geometry the schema promises, and ZoneScope animates, triggers and
 * disposes what a level built.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
    PRIMITIVE_TYPES, compilePrimitive, pointInBody, ZoneScope,
} from '../../src/zone-setup/primitives.ts';
import { JS_SIM_KERNELS, createWasmSimKernels } from '../../src/wasm-bridge.js';
// The gameplay primitives are a lazy chunk; the compile tests call it directly.
import '../../src/zone-setup/gameplay-primitives.ts';
import { loadMarblePhysicsWasmForNode } from '../../server/wasm-kernels.mjs';
import { PRIMITIVE_ZONE_TYPES } from '../../src/levels/map-normalize.js';
import { quatRotateVec3 } from '../../src/math.ts';
import { ROOT } from './level-sources.js';
import { buildHeadlessLevel, stepHeadless } from '../../src/game/headless/headless-level.js';
import { mapToRuntimeLevel } from '../../src/levels/map-normalize.js';

console.log('test_primitives.js');

const close = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;
const vecClose = (v, w, eps = 1e-6) => close(v.x, w.x, eps) && close(v.y, w.y, eps) && close(v.z, w.z, eps);

// ── One type list: builder, loader, schema, Python publish check ────────────
const sorted = (xs) => [...xs].sort();
assert.deepEqual(sorted(PRIMITIVE_ZONE_TYPES), sorted(PRIMITIVE_TYPES), 'map-normalize.js PRIMITIVE_ZONE_TYPES');
const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'assets', 'schemas', 'map-schema.json'), 'utf8'));
// boost_pad → boostPadZone
const defName = (t) => `${t.replace(/_(\w)/g, (_m, c) => c.toUpperCase())}Zone`;
for (const t of PRIMITIVE_TYPES) assert.ok(schema.definitions[defName(t)], `map-schema.json defines ${defName(t)}`);
const py = fs.readFileSync(path.join(ROOT, 'backend', 'storage', 'services', 'map_validation.py'), 'utf8');
const pyTypes = [...(py.match(/PRIMITIVE_ZONE_TYPES = frozenset\(\{([^}]*)\}\)/)?.[1] ?? '').matchAll(/"(\w+)"/g)].map((m) => m[1]);
assert.deepEqual(sorted(pyTypes), sorted(PRIMITIVE_TYPES), 'map_validation.py PRIMITIVE_ZONE_TYPES');
const handlers = JSON.parse(fs.readFileSync(path.join(ROOT, 'assets', 'schemas', 'zone-handlers.json'), 'utf8')).handlers;
for (const t of PRIMITIVE_TYPES) assert.ok(handlers.includes(t), `zone-handlers.json lists ${t}`);

// ── Ramp: the top surface runs from → to ────────────────────────────────────
{
    const from = { x: 2, y: 4, z: 0 };
    const to = { x: 2, y: 0, z: 20 };
    const { body } = compilePrimitive({ type: 'ramp', from: [2, 4, 0], to: [2, 0, 20], width: 6, thickness: 1 });
    const topAt = (zSign) => {
        const local = { x: 0, y: body.halfExtents.y, z: zSign * body.halfExtents.z };
        const r = quatRotateVec3(body.rot, local);
        return { x: body.pos.x + r.x, y: body.pos.y + r.y, z: body.pos.z + r.z };
    };
    assert.ok(vecClose(topAt(-1), from), `ramp top starts at from (got ${JSON.stringify(topAt(-1))})`);
    assert.ok(vecClose(topAt(1), to), `ramp top ends at to (got ${JSON.stringify(topAt(1))})`);
    assert.ok(close(body.halfExtents.x, 3) && close(body.halfExtents.y, 0.5), 'ramp width/thickness are full extents');
    assert.equal(body.kind, 'fixed');
}

// ── Box: size is full extents; named-axis rotation; surface presets ─────────
{
    const { body } = compilePrimitive({ type: 'box', pos: [1, 2, 3], size: [4, 2, 6], rot: { yawDeg: 90 }, material: 'ice' });
    assert.ok(vecClose(body.halfExtents, { x: 2, y: 1, z: 3 }));
    assert.ok(vecClose(quatRotateVec3(body.rot, { x: 0, y: 0, z: 1 }), { x: 1, y: 0, z: 0 }), 'yawDeg 90 turns +Z to +X');
    assert.ok(body.friction < 0.1, 'ice preset gives low friction');
    const explicit = compilePrimitive({ type: 'box', pos: [0, 0, 0], size: [1, 1, 1], material: 'ice', friction: 0.5 }).body;
    assert.equal(explicit.friction, 0.5, 'explicit friction beats the preset');
}

// ── Mover: ping-pong along the path, phase offsets, kinematic ───────────────
{
    const c = compilePrimitive({ type: 'mover', size: [2, 1, 2], path: [[0, 0, 0], [10, 0, 0]], period: 4, ease: 'linear' });
    assert.equal(c.body.kind, 'kinematic');
    assert.ok(vecClose(c.poseAt(0).pos, { x: 0, y: 0, z: 0 }));
    assert.ok(vecClose(c.poseAt(1).pos, { x: 5, y: 0, z: 0 }));
    assert.ok(vecClose(c.poseAt(2).pos, { x: 10, y: 0, z: 0 }), 'reaches the end at half period');
    assert.ok(vecClose(c.poseAt(3).pos, { x: 5, y: 0, z: 0 }), 'comes back');
    const phased = compilePrimitive({ type: 'mover', size: [2, 1, 2], path: [[0, 0, 0], [10, 0, 0]], period: 4, ease: 'linear', phase: 0.5 });
    assert.ok(vecClose(phased.poseAt(0).pos, { x: 10, y: 0, z: 0 }), 'phase 0.5 starts at the far end');
}

// ── Spinner: rpm about its axis ─────────────────────────────────────────────
{
    const c = compilePrimitive({ type: 'spinner', pos: [0, 1, 0], size: [8, 1, 1], axis: 'y', rpm: 15 });
    const tip = (t) => quatRotateVec3(c.poseAt(t).rot, { x: 1, y: 0, z: 0 });
    assert.ok(vecClose(tip(0), { x: 1, y: 0, z: 0 }));
    assert.ok(vecClose(tip(1), { x: 0, y: 0, z: -1 }), '15 rpm turns a quarter per second (yaw +90° maps +X to -Z)');
}

// ── Trigger: sensor volume, enter vs stay ───────────────────────────────────
{
    const c = compilePrimitive({ type: 'trigger', pos: [0, 0, 0], size: [2, 2, 2], do: { boost: [0, 5, 0] } });
    assert.equal(c.body.kind, 'sensor');
    assert.ok(pointInBody(c.body, { x: 0.9, y: 0, z: 0 }) && !pointInBody(c.body, { x: 1.1, y: 0, z: 0 }));

    const fakeBody = (p) => {
        const v = { x: 0, y: 0, z: 0 };
        return {
            p, v,
            translation: () => p, linvel: () => v, mass: () => 2,
            setLinvel(n) { Object.assign(v, n); },
            applyImpulse(i) { v.x += i.x / 2; v.y += i.y / 2; v.z += i.z / 2; },
            setNextKinematicTranslation() {}, setNextKinematicRotation() {},
        };
    };
    for (const on of ['enter', 'stay']) {
        const scope = new ZoneScope();
        scope.addTrigger(c.body, on, c.trigger.action);
        const rb = fakeBody({ x: 0, y: 0, z: 0 });
        const host = { marbles: [{ rigidBody: rb }] };
        scope.tick(host, 1 / 60);
        scope.tick(host, 1 / 60);
        assert.ok(close(rb.v.y, on === 'enter' ? 5 : 10), `${on}: boost is a velocity change (got ${rb.v.y})`);
        rb.p.x = 5; scope.tick(host, 1 / 60);
        rb.p.x = 0; scope.tick(host, 1 / 60);
        assert.ok(close(rb.v.y, on === 'enter' ? 10 : 15), `${on}: re-entering fires again`);
    }
}

// ── Gameplay primitives: boost_pad, teleporter, magnet, rail ────────────────
/** A body that integrates impulses on a 2 kg marble; teleports via setTranslation. */
const marbleBody = (p, v = { x: 0, y: 0, z: 0 }) => ({
    p, v,
    translation: () => ({ ...p }), linvel: () => ({ ...v }), mass: () => 2,
    setLinvel(n) { Object.assign(v, n); },
    setAngvel() {},
    setTranslation(t) { Object.assign(p, t); },
    applyImpulse(i) { v.x += i.x / 2; v.y += i.y / 2; v.z += i.z / 2; },
    setNextKinematicTranslation() {}, setNextKinematicRotation() {},
});
const scopeWith = (zone) => {
    const scope = new ZoneScope();
    const c = compilePrimitive(zone);
    scope.addEffect(c.effect);
    return { scope, c };
};
const wasmInstance = await loadMarblePhysicsWasmForNode();
assert.ok(wasmInstance, 'public/wasm/marble_physics.wasm loads under Node (the verifier needs it)');
const KERNEL_SETS = [JS_SIM_KERNELS, createWasmSimKernels(wasmInstance)];
assert.deepEqual(KERNEL_SETS.map((k) => k.backend), ['js', 'wasm']);

{
    // Pad yawed 90°: its local +Z push points along world +X.
    const { scope, c } = scopeWith({ type: 'boost_pad', pos: [0, 0, 0], rot: { yawDeg: 90 }, strength: 12, cooldown: 1 });
    assert.equal(c.body.kind, 'sensor');
    assert.ok(vecClose(c.effect.dv, { x: 12, y: 0, z: 0 }, 1e-9), `pad pushes along its yawed +Z (got ${JSON.stringify(c.effect.dv)})`);
    assert.ok(pointInBody(c.effect.volume, { x: 0, y: 0.6, z: 0 }), 'a resting marble centre (r ≈ 0.5) is inside the pad volume');
    assert.ok(!pointInBody(c.effect.volume, { x: 0, y: 1.3, z: 0 }), 'reach ends 1.2 m above the pad');
    const rb = marbleBody({ x: 0, y: 0.5, z: 0 });
    const host = { marbles: [{ rigidBody: rb }] };
    scope.tick(host, 1 / 60);
    assert.ok(close(rb.v.x, 12), 'Δv is mass-independent');
    for (let i = 0; i < 30; i++) scope.tick(host, 1 / 60);
    assert.ok(close(rb.v.x, 12), 'cooldown holds while the marble stays on the pad');
    for (let i = 0; i < 40; i++) scope.tick(host, 1 / 60);
    assert.ok(close(rb.v.x, 24), 'fires again once the cooldown has passed');
    assert.equal(c.visuals.length, 1, 'pad renders');
}

{
    const { scope } = scopeWith({ type: 'teleporter', pos: [0, 1, 0], exit: [20, 5, 0], twoWay: true });
    const rb = marbleBody({ x: 0, y: 1, z: 0 }, { x: 3, y: 0, z: 0 });
    const host = { marbles: [{ rigidBody: rb }] };
    scope.tick(host, 1 / 60);
    assert.ok(vecClose(rb.p, { x: 20, y: 5, z: 0 }), 'entering A lands at the exit');
    assert.ok(close(rb.v.x, 3), 'keeps velocity by default');
    scope.tick(host, 1 / 60);
    assert.ok(vecClose(rb.p, { x: 20, y: 5, z: 0 }), 'arriving in B does not bounce straight back');
    rb.p.x = 30; scope.tick(host, 1 / 60);
    rb.p.x = 20; scope.tick(host, 1 / 60);
    assert.ok(vecClose(rb.p, { x: 0, y: 1, z: 0 }), 'twoWay: re-entering B returns to A');

    const oneWay = scopeWith({ type: 'teleporter', pos: [0, 1, 0], exit: [20, 5, 0], keepVelocity: false, exitVelocity: [0, 0, 4] });
    const rb2 = marbleBody({ x: 20, y: 5, z: 0 }, { x: 9, y: 0, z: 0 });
    oneWay.scope.tick({ marbles: [{ rigidBody: rb2 }] }, 1 / 60);
    assert.ok(vecClose(rb2.p, { x: 20, y: 5, z: 0 }), 'one-way: the exit is not an entrance');
    rb2.p.x = 0; rb2.p.y = 1;
    oneWay.scope.tick({ marbles: [{ rigidBody: rb2 }] }, 1 / 60);
    assert.ok(vecClose(rb2.v, { x: 0, y: 0, z: 4 }), 'keepVelocity: false sets exitVelocity');
}

for (const kernels of KERNEL_SETS) {
    const tag = `[${kernels.backend}]`;
    {
        const { scope } = scopeWith({ type: 'magnet', pos: [0, 0, 0], strength: 40, radius: 6 });
        const rb = marbleBody({ x: 2, y: 0, z: 0 });
        const host = { marbles: [{ rigidBody: rb }], simKernels: kernels };
        scope.tick(host, 0.5);
        // 40 / 2² = 10 m/s² toward the core for 0.5 s.
        assert.ok(close(rb.v.x, -5, 1e-4) && close(rb.v.y, 0) && close(rb.v.z, 0), `${tag} magnet pulls toward its core (got ${JSON.stringify(rb.v)})`);
        const far = marbleBody({ x: 7, y: 0, z: 0 });
        scope.tick({ marbles: [{ rigidBody: far }], simKernels: kernels }, 0.5);
        assert.ok(vecClose(far.v, { x: 0, y: 0, z: 0 }), `${tag} no force beyond radius`);
        const repel = scopeWith({ type: 'magnet', pos: [0, 0, 0], strength: -40 });
        const rb2 = marbleBody({ x: 0, y: 0, z: 2 });
        repel.scope.tick({ marbles: [{ rigidBody: rb2 }], simKernels: kernels }, 0.5);
        assert.ok(rb2.v.z > 4.9, `${tag} negative strength repels`);
    }
    {
        const { scope, c } = scopeWith({ type: 'rail', path: [[0, 2, 0], [0, 2, 10], [10, 2, 10]], stiffness: 50, damping: 0, speed: 6, drive: 20 });
        assert.equal(c.visuals.length, 2, 'one rail segment visual per path span');
        const rb = marbleBody({ x: 0.5, y: 2, z: 5 });
        scope.tick({ marbles: [{ rigidBody: rb }], simKernels: kernels }, 0.1);
        // Spring: 50 · 0.5 m toward the rail for 0.1 s = 2.5 m/s in −x; drive: +z.
        assert.ok(close(rb.v.x, -2.5, 1e-4), `${tag} spring pulls onto the rail (got ${rb.v.x})`);
        assert.ok(close(rb.v.z, 2, 1e-4), `${tag} drive accelerates along the segment (got ${rb.v.z})`);
        const fast = marbleBody({ x: 0, y: 2, z: 5 }, { x: 0, y: 0, z: 8 });
        scope.tick({ marbles: [{ rigidBody: fast }], simKernels: kernels }, 0.1);
        assert.ok(close(fast.v.z, 8, 1e-4), `${tag} no drive above the rail speed`);
        const end = marbleBody({ x: 10.3, y: 2, z: 10 });
        scope.tick({ marbles: [{ rigidBody: end }], simKernels: kernels }, 0.1);
        assert.ok(vecClose(end.v, { x: 0, y: 0, z: 0 }), `${tag} released past the end of the rail`);
        const away = marbleBody({ x: 3, y: 2, z: 5 });
        scope.tick({ marbles: [{ rigidBody: away }], simKernels: kernels }, 0.1);
        assert.ok(vecClose(away.v, { x: 0, y: 0, z: 0 }), `${tag} not captured beyond radius`);
    }
}

// ── End to end: gameplay primitives in a headless v2 map ────────────────────
{
    const map = {
        schemaVersion: 2, id: 'gameplay_primitives', name: 'Gameplay primitives', version: '1.0.0',
        spawn: [0, 1.5, 0],
        goal: { pos: [0, 1, 60], size: [6, 3, 4] },
        camera: { mode: 'follow' },
        zones: [
            { type: 'box', pos: [0, -0.25, 20], size: [10, 0.5, 44] },
            { type: 'boost_pad', pos: [0, 0, 4], strength: 14 },
            { type: 'teleporter', pos: [0, 1, 30], exit: [0, 2, 52], size: [6, 2, 2] },
            { type: 'box', pos: [0, -0.25, 58], size: [10, 0.5, 14] },
            { type: 'magnet', pos: [0, 0.5, 62], strength: 8, radius: 10 },
            { type: 'rail', path: [[20, 3, 0], [20, 3, 10]] },
        ],
    };
    const level = mapToRuntimeLevel(map, 'json');
    const game = await buildHeadlessLevel(level);
    assert.equal(game.zoneScope.effects.length, 4, 'one effect per gameplay primitive');
    const rb = game.world.createRigidBody((await import('@dimforge/rapier3d-compat')).default.RigidBodyDesc.dynamic().setTranslation(0, 0.5, 2).setCcdEnabled(true));
    const RAPIER = (await import('@dimforge/rapier3d-compat')).default;
    game.world.createCollider(RAPIER.ColliderDesc.ball(0.5).setDensity(1.5).setFriction(0.015).setRestitution(0.8), rb);
    game.marbles.push({ rigidBody: rb, initialPos: { x: 0, y: 0.5, z: 2 }, respawnPos: { x: 0, y: 0.5, z: 2 }, radius: 0.5 });
    rb.setLinvel({ x: 0, y: 0, z: 3 }, true);
    let maxZ = 0;
    let reached = false;
    stepHeadless(game, 600, {
        afterStep: () => {
            const p = rb.translation();
            maxZ = Math.max(maxZ, p.z);
            reached = p.z > 57 && p.z < 63 && p.y > 0 && p.y < 3;
            return reached;
        },
    });
    assert.ok(reached, `pad → portal → magnet carries the marble to the goal (max z ${maxZ.toFixed(1)})`);
}

// ── ZoneScope: drives kinematics from sim time, pauses, disposes everything ─
{
    const scope = new ZoneScope();
    const c = compilePrimitive({ type: 'mover', size: [1, 1, 1], path: [[0, 0, 0], [0, 4, 0]], period: 2, ease: 'linear' });
    let next = null;
    const body = { setNextKinematicTranslation(t) { next = t; }, setNextKinematicRotation() {} };
    scope.addAnimated({ body, entity: 'e', halfExtents: c.body.halfExtents, poseAt: c.poseAt });
    scope.tick({}, 0.5);
    assert.ok(close(next.y, 2), 'quarter period → halfway up');
    scope.tick({}, 0.5, undefined, true);
    assert.ok(close(next.y, 2), 'paused (time stop) holds the pose');

    scope.addBody('b1');
    scope.addEntity('e1');
    scope.addMaterialInstance('m1');
    const removed = [];
    const host = {
        world: { removeRigidBody: (b) => removed.push(`body:${b}`) },
        scene: { remove: (e) => removed.push(`scene:${e}`) },
        engine: { destroyEntity: (e) => removed.push(`entity:${e}`), destroyMaterialInstance: (m) => removed.push(`mi:${m}`) },
    };
    scope.dispose(host);
    assert.deepEqual(removed, ['body:b1', 'scene:e1', 'entity:e1', 'mi:m1'], 'dispose frees bodies, entities and material instances');
    assert.equal(scope.size, 0);
    assert.equal(scope.time, 0);
    assert.equal(scope.animated.length, 0);
}

// ── End to end: a v2 map builds into the headless world and moves ───────────
{
    const map = JSON.parse(fs.readFileSync(path.join(ROOT, 'assets', 'maps', 'quantum_core.json'), 'utf8'));
    const level = mapToRuntimeLevel(map, 'json');
    const game = await buildHeadlessLevel(level);
    const movers = map.zones.filter((z) => z.type === 'mover').length;
    assert.equal(game.zoneScope.animated.length, movers, 'every mover is animated by the scope');
    const body = game.zoneScope.animated[0].body;
    const before = { ...body.translation() };
    stepHeadless(game, 60);
    assert.ok(!vecClose(before, body.translation(), 1e-3), 'movers advance with simulated time');
    const bodiesBefore = game.world.bodies.len();
    const owned = game.zoneScope.bodies.length;
    assert.ok(owned > 0);
    game.zoneScope.dispose(game);
    assert.equal(game.world.bodies.len(), bodiesBefore - owned, 'dispose removes exactly the scope-owned bodies');
}

console.log(`✓ Primitives OK (${PRIMITIVE_TYPES.join(', ')})`);
