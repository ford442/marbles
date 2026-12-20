/**
 * The deterministic sim (src/sim/): events, determinism of `sim.hash()`,
 * snapshot / restore, the worker split (`applyCommands` + `completeExternalSteps`),
 * the gravity-aware ground probe, and the input side every runtime shares —
 * `PlayerCommandSource` (live game + ranked runs), the live sim's roster and
 * the networked movement bits.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import RAPIER from '@dimforge/rapier3d-compat';
import {
    KEY_BACK, KEY_FORWARD, KEY_LEFT, KEY_RIGHT, NO_COMMAND, JUMP_CHARGE_STEPS, YAW_UNITS,
    CHECKPOINT_RESPAWN_LIFT, JUMP_DV_MAX, SIM_STEP, createMarbleBody, createSim, isGrounded,
    marbleBodySpec, quantizeJumpCharge,
} from '../src/sim/index.ts';
import { RapierPhysicsQueries } from '../src/game/systems/physics-queries.ts';
import { PlayerCommandSource, heldMoveKeys } from '../src/game/input/player-commands.ts';
import { activeSim, createLiveSim, localCommands, setLocalBoosts } from '../src/game/systems/live-sim.ts';
import { simKeysFromInputBits } from '../src/game/network/movement-bits.ts';
import { buildRunWorld, createRunSim } from '../src/game/ranked/run-world.ts';
import { trackFromSolution, trackSteps } from '../src/game/ranked/input-track.ts';
import { RankedRun } from '../src/game/ranked/ranked-run.ts';
import { mapToRuntimeLevel } from '../src/levels/map-normalize.js';
import { marblesInfo } from '../src/marbles_data.js';

await RAPIER.init();

const REF = marblesInfo.find((m) => m.id === 'classic_red');
const readMap = (name) => JSON.parse(fs.readFileSync(new URL(`../assets/maps/${name}.json`, import.meta.url), 'utf8'));
const FORWARD = Object.freeze({ keys: KEY_FORWARD, yaw: 0, jump: -1, respawn: false });
/** Rapier stores poses as f32. */
const assertNear = (v, want, label) => {
    for (const k of ['x', 'y', 'z']) assert.ok(Math.abs(v[k] - want[k]) < 1e-6, `${label}: ${k} ${v[k]} vs ${want[k]}`);
};

/**
 * A 40 m runway (top at y = 0.5) with a checkpoint at z = 10 and a goal at
 * z = 20, a reference marble at the origin: the sim with nothing level-built.
 */
function flatCourse({ gravityScale } = {}) {
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    const floor = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, 0, 15));
    world.createCollider(RAPIER.ColliderDesc.cuboid(4, 0.5, 25), floor);
    const info = gravityScale === undefined ? REF : { ...REF, gravityScale };
    const pos = { x: 0, y: 1.05, z: 0 };
    const { rigidBody, collider } = createMarbleBody(RAPIER, world, marbleBodySpec(info, pos));
    const marble = { rigidBody, collider, initialPos: { ...pos }, respawnPos: { ...pos } };
    const env = {
        world,
        queries: new RapierPhysicsQueries(() => env.world),
        checkpoints: [{ pos: { x: 0, y: 1, z: 10 }, halfExtents: { x: 3, y: 1, z: 0.5 } }],
        advance(dt) {
            env.world.timestep = dt;
            env.world.step();
        },
        saveState: () => null,
        restoreState(w) { env.world = w; },
    };
    const level = { goals: [{ id: 'g', range: { x: [-3, 3], y: [0, 3], z: [19, 21] } }] };
    const sim = createSim({ rapier: RAPIER, level, env, players: [{ marble, radius: 0.5 }], seed: 7 });
    return { sim, world: () => env.world, marble, env };
}

/** Step `sim` with `command` until `until(events)` or `max` steps; returns every event. */
function run(sim, command, max, until = () => false) {
    const all = [];
    for (let i = 0; i < max; i++) {
        const events = sim.step([command]);
        all.push(...events);
        if (until(events)) break;
    }
    return all;
}

// ── Rules and events ─────────────────────────────────────────────────────────
{
    const { sim, marble } = flatCourse();
    run(sim, NO_COMMAND, 30); // settle on the runway
    assert.ok(sim.isGrounded(), 'resting on the runway is grounded');

    const events = run(sim, FORWARD, 600, (ev) => ev.some((e) => e.type === 'finish'));
    const types = events.map((e) => e.type);
    assert.deepEqual(types, ['checkpoint', 'goal', 'finish'], 'checkpoint, then goal, then finish');
    assert.deepEqual(events[0], { type: 'checkpoint', player: 0, index: 0 });
    assert.deepEqual(marble.respawnPos, { x: 0, y: 1 + CHECKPOINT_RESPAWN_LIFT, z: 10 }, 'checkpoint moves the respawn point');
    assert.equal(events[2].step, sim.steps);
    assert.ok(sim.finished && sim.done);
    assert.equal(sim.timeSec, sim.players[0].finishStep * SIM_STEP);
    // Finished: goals and checkpoints aren't re-reported, the step still runs.
    assert.deepEqual(sim.step([FORWARD]).filter((e) => e.type !== 'respawn'), []);

    // Falling below the kill plane respawns at the checkpoint and forgets goals.
    sim.resetProgress();
    marble.rigidBody.setTranslation({ x: 0, y: -25, z: 0 }, true);
    const fall = sim.step([NO_COMMAND]);
    assert.deepEqual(fall, [{ type: 'respawn', player: 0, reason: 'fall' }]);
    assertNear(marble.rigidBody.translation(), marble.initialPos, 'resetProgress cleared the checkpoint respawn');
    assertNear(marble.rigidBody.linvel(), { x: 0, y: 0, z: 0 }, 'respawned at rest');
    assert.equal(sim.players[0].falls, 1);

    // A manual respawn is a command.
    const manual = sim.step([{ ...NO_COMMAND, respawn: true }]);
    assert.deepEqual(manual[0], { type: 'respawn', player: 0, reason: 'manual' });
    assert.equal(sim.players[0].falls, 1, 'manual respawns are not falls');
}

// ── Ground jump ──────────────────────────────────────────────────────────────
{
    const { sim, marble } = flatCourse();
    run(sim, NO_COMMAND, 30);
    const vy = marble.rigidBody.linvel().y;
    const events = sim.step([{ ...NO_COMMAND, jump: JUMP_CHARGE_STEPS }]);
    assert.deepEqual(events, [{ type: 'jump', player: 0, charge: 1 }]);
    const dv = marble.rigidBody.linvel().y - vy;
    assert.ok(Math.abs(dv - (JUMP_DV_MAX - 9.81 * SIM_STEP)) < 0.2, `full-charge jump Δv ${dv}`);
    run(sim, NO_COMMAND, 5);
    assert.equal(sim.isGrounded(), false, 'airborne after the jump');
    assert.deepEqual(sim.step([{ ...NO_COMMAND, jump: 100 }]), [], 'no jump in the air');
}

// ── Ground probe follows gravity ─────────────────────────────────────────────
{
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    const ceiling = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, 3, 0));
    world.createCollider(RAPIER.ColliderDesc.cuboid(4, 0.5, 4), ceiling);
    const { rigidBody } = createMarbleBody(RAPIER, world, marbleBodySpec({ ...REF, gravityScale: -1 }, { x: 0, y: 1, z: 0 }));
    for (let i = 0; i < 90; i++) world.step();
    const queries = new RapierPhysicsQueries(() => world);
    assert.ok(Math.abs(rigidBody.translation().y - 2) < 0.05, 'negative gravity rests under the ceiling');
    assert.equal(isGrounded(queries, rigidBody, 0.5), true, 'a ceiling is ground under negative gravity');
    rigidBody.setGravityScale(1, true);
    assert.equal(isGrounded(queries, rigidBody, 0.5), false, 'nothing below under normal gravity');
}

// ── Determinism, snapshot / restore ──────────────────────────────────────────
{
    const script = (i) => (i % 90 < 60 ? FORWARD : { keys: KEY_LEFT | KEY_BACK, yaw: 1440, jump: i === 75 ? 120 : -1, respawn: false });
    const trace = () => {
        const { sim } = flatCourse();
        const hashes = [];
        for (let i = 0; i < 240; i++) {
            sim.step([script(i)]);
            hashes.push(sim.hash());
        }
        return hashes;
    };
    const a = trace();
    assert.deepEqual(trace(), a, 'same commands, same hash every step');
    assert.equal(new Set(a).size, a.length, 'the hash moves every step');

    const { sim } = flatCourse();
    for (let i = 0; i < 100; i++) sim.step([script(i)]);
    assert.equal(sim.hash(), a[99]);
    const snap = sim.snapshot();
    const after = [];
    for (let i = 100; i < 160; i++) {
        sim.step([script(i)]);
        after.push(sim.hash());
    }
    assert.deepEqual(after, a.slice(100, 160));
    sim.restore(snap);
    assert.equal(sim.hash(), a[99], 'restore puts the hash back');
    const again = [];
    for (let i = 100; i < 160; i++) {
        sim.step([script(i)]);
        again.push(sim.hash());
    }
    assert.deepEqual(again, after, 'and the steps after it replay exactly');
}

// ── Worker split: applyCommands + external step + completeExternalSteps ─────
{
    const direct = flatCourse();
    const split = flatCourse();
    for (let i = 0; i < 120; i++) {
        const cmd = i === 40 ? { ...FORWARD, jump: 200 } : FORWARD;
        const e1 = direct.sim.step([cmd]);
        const e2 = split.sim.applyCommands([cmd]);
        split.env.advance(SIM_STEP);
        split.sim.completeExternalSteps(1, e2);
        assert.deepEqual(e2, e1, `same events at step ${i}`);
    }
    assert.equal(split.sim.hash(), direct.sim.hash(), 'the split step is the same step');
}

// ── Headless levels: a mover map snapshots, a trigger map refuses ────────────
{
    const map = readMap('quantum_core');
    const level = mapToRuntimeLevel(map, 'json');
    const steps = [...trackSteps(trackFromSolution(map.solution.inputs, REF.id, [0, 0]))];
    const sim = createRunSim(await buildRunWorld(level, REF), level);
    for (let i = 0; i < 200; i++) sim.step([steps[i]]);
    const snap = sim.snapshot();
    const tail = [];
    for (let i = 200; i < steps.length && !sim.done; i++) {
        sim.step([steps[i]]);
        tail.push(sim.hash());
    }
    assert.ok(sim.finished, 'quantum_core solution finishes');
    const finishStep = sim.steps;
    sim.restore(snap);
    const replayed = [];
    for (let i = 200; i < steps.length && !sim.done; i++) {
        sim.step([steps[i]]);
        replayed.push(sim.hash());
    }
    assert.deepEqual(replayed, tail, 'movers resume from a snapshot bit-exactly');
    assert.equal(sim.steps, finishStep);

    const triggers = mapToRuntimeLevel(readMap('aether_core'), 'json');
    const blocked = createRunSim(await buildRunWorld(triggers, REF), triggers);
    assert.throws(() => blocked.snapshot(), /phase 2/, 'trigger latches are not snapshot state yet');
}

// ── PlayerCommandSource: the live game's and ranked runs' input ─────────────
{
    const host = { keys: {}, aimYaw: 0, cameraMode: 'follow', isChargingJump: false, jumpCharge: 0 };
    const src = new PlayerCommandSource(host);
    assert.deepEqual(src.next(), { keys: 0, yaw: 0, jump: -1, respawn: false });
    host.keys = { KeyW: true, ArrowLeft: true };
    host.aimYaw = Math.PI / 2;
    assert.deepEqual(src.next(), { keys: KEY_FORWARD | KEY_LEFT, yaw: YAW_UNITS / 4, jump: -1, respawn: false });
    host.cameraMode = 'side-scroller';
    assert.equal(src.next().yaw, (3 * YAW_UNITS) / 4, 'side-scroller forward is −X');
    host.cameraMode = 'orbit';
    assert.equal(src.next().keys, 0, 'orbit mode turns the camera, not the marble');
    assert.equal(heldMoveKeys({ KeyS: true, KeyD: true }, 'fpv'), KEY_BACK | KEY_RIGHT);

    src.beginJumpCharge();
    assert.equal(host.isChargingJump, true);
    for (let i = 0; i < 10; i++) src.next();
    assert.ok(Math.abs(host.jumpCharge - 0.3) < 1e-12, 'charge counts sim steps (0.03 each)');
    assert.equal(src.releaseJumpCharge(), true);
    assert.equal(host.isChargingJump, false);
    assert.equal(src.next().jump, quantizeJumpCharge(0.3), 'the release rides the next step');
    assert.equal(src.next().jump, -1, 'once');
    assert.equal(src.releaseJumpCharge(), false, 'nothing to release');

    src.requestRespawn();
    assert.equal(src.next().respawn, true);
    assert.equal(src.next().respawn, false);
    src.beginJumpCharge();
    src.next();
    src.cancelJumpCharge();
    assert.equal(src.releaseJumpCharge(), false, 'a cancelled charge never jumps');
}

// ── A ranked run steps the shared command source ─────────────────────────────
{
    const map = readMap('tutorial');
    const level = mapToRuntimeLevel(map, 'json');
    const input = { keys: { ArrowUp: true }, aimYaw: 0, cameraMode: 'follow', isChargingJump: false, jumpCharge: 0 };
    const playerCommands = new PlayerCommandSource(input);
    const game = { playerCommands, playerMarble: null, movingPlatforms: [], rotatingPlatforms: [], dynamicObjects: [] };
    const ranked = new RankedRun(game, level, 'tutorial', await buildRunWorld(level, REF), REF.id, false);
    ranked.arm();
    const events = [];
    for (let i = 0; i < 20; i++) ranked.step(events);
    playerCommands.requestRespawn();
    ranked.step(events);
    assert.deepEqual(events.map((e) => e.type), ['respawn'], 'the ranked sim took the queued respawn');
    const track = ranked.recorder.toTrack();
    assert.equal(track.totalSteps, 21);
    assert.equal(track.segments[0].keys, KEY_FORWARD, 'held keys recorded from the shared source');

    // The same commands through a fresh run sim land on the same bits.
    const replay = createRunSim(await buildRunWorld(level, REF), level);
    for (const step of trackSteps(track)) replay.step([step]);
    assert.equal(replay.hash(), ranked.sim.hash(), 'the recorded track replays to the same sim hash');
}

// ── The live sim: roster, local player, boosts ───────────────────────────────
{
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    const marbles = [0, 1, 2].map((i) => {
        const pos = { x: i * 2, y: 1, z: 0 };
        const { rigidBody, collider } = createMarbleBody(RAPIER, world, marbleBodySpec(REF, pos));
        return { rigidBody, collider, initialPos: pos, respawnPos: { ...pos }, scale: i === 2 ? 2 : 1 };
    });
    let stepped = 0;
    const game = {
        world,
        physicsWorld: { step() { stepped++; world.step(); } },
        physicsQueries: new RapierPhysicsQueries(() => world),
        physicsClock: { step: SIM_STEP },
        checkpoints: [],
        marbles,
        playerMarble: marbles[1],
    };
    const sim = createLiveSim(game, { goals: [] });
    game.sim = sim;
    assert.equal(sim.players.length, 3, 'every marble of the level is a player');
    assert.equal(sim.players[2].radius, 1, 'radius follows the marble scale');
    marbles[2].scale = 3;
    assert.equal(sim.players[2].radius, 1.5, '… live (size abilities rescale it)');
    const cmds = localCommands(game, sim, FORWARD);
    assert.equal(cmds.length, 2);
    assert.equal(cmds[0], undefined);
    assert.equal(cmds[1], FORWARD, 'the command drives the selected marble');
    setLocalBoosts(game, sim, 2, 1);
    assert.deepEqual(sim.players.map((p) => p.moveBoost), [1, 2, 1]);
    sim.step(cmds);
    assert.equal(stepped, 1, 'one sim step is one PhysicsWorld.step');
    assert.ok(marbles[1].rigidBody.linvel().z > 0 && marbles[0].rigidBody.linvel().z === 0, 'only the local marble moved');
    assert.equal(activeSim(game), sim);
    assert.equal(activeSim({ ...game, rankedRun: { active: true, sim: 'ranked' } }), 'ranked', 'a ranked run owns the player');
    assert.throws(() => sim.snapshot(), /outside the sim/);
}

// ── Networked movement bits (Party Race) ─────────────────────────────────────
{
    // input-bitfield.js order: ArrowUp, ArrowDown, ArrowLeft, ArrowRight, KeyW, KeyS, KeyA, KeyD.
    assert.equal(simKeysFromInputBits(0b0000_0001), KEY_FORWARD);
    assert.equal(simKeysFromInputBits(0b0001_0000), KEY_FORWARD, 'WASD moves networked marbles too');
    assert.equal(simKeysFromInputBits(0b1010_0100), KEY_LEFT | KEY_BACK | KEY_RIGHT);
    assert.equal(simKeysFromInputBits(1 << 9), 0, 'ability bits are not movement');
}

console.log('test_sim: ok');
