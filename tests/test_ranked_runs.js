/**
 * Ranked runs (src/game/ranked/) and the server verifier (server/verify-run.ts):
 * deterministic aim trig, the m3i1 input-track codec, the world fingerprint,
 * the map hash, and verifyRun's verdicts on honest and tampered runs.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mapToRuntimeLevel } from '../src/levels/map-normalize.js';
import { marblesInfo } from '../src/marbles_data.js';
import { YAW_UNITS, yawSinCos, yawUnitsFromRadians, wrapYawUnits } from '../src/game/ranked/det-trig.ts';
import {
    InputTrackRecorder, decodeInputTrack, decodeInputTrackString, encodeInputTrack, encodeInputTrackString,
    trackFromSolution, trackSteps, trimTrack, JUMP_CHARGE_STEPS, KEY_FORWARD, KEY_LEFT, NO_INPUT,
} from '../src/game/ranked/input-track.ts';
import { buildRunWorld, worldFingerprint } from '../src/game/ranked/run-world.ts';
import { RunSim } from '../src/game/ranked/run-sim.ts';
import { canonicalJson, mapHash } from '../src/game/ranked/map-hash.ts';
import { decodeReplayString } from '../src/game/systems/replay-codec.ts';
import { verifyRun } from '../server/verify-run.ts';
import { JS_SIM_KERNELS, createWasmSimKernels } from '../src/wasm-bridge.js';
import { loadMarblePhysicsWasmForNode } from '../server/wasm-kernels.mjs';

const REF = marblesInfo.find((m) => m.id === 'classic_red');
const readMap = (name) => JSON.parse(fs.readFileSync(new URL(`../assets/maps/${name}.json`, import.meta.url), 'utf8'));

// ── Deterministic trig ───────────────────────────────────────────────────────
{
    const dv = new DataView(new ArrayBuffer(8));
    const bits = (v) => { dv.setFloat64(0, v); return dv.getBigUint64(0).toString(16).padStart(16, '0'); };
    // Golden bit patterns: any change to the polynomial or the reduction moves
    // every recorded run, so it must be deliberate (bump RANKED_FORMAT_VERSION).
    const golden = {
        1: ['3f51df4666db9959', '3feffffec095e462'],
        37: ['3fa4a8ba03fade9e', '3feff9541ce2975a'],
        720: ['3fe6a09e667f3bcc', '3fe6a09e667f3bcd'],
        959: ['3febb202021f9826', '3fe007bc87410b92'],
        3000: ['bfc0b5150f6da2d0', 'bfefb9ea92ec689b'],
    };
    for (const [u, [s, c]] of Object.entries(golden)) {
        assert.deepEqual(yawSinCos(Number(u)).map(bits), [s, c], `yawSinCos(${u}) bits`);
    }
    assert.deepEqual(yawSinCos(0), [0, 1]);
    assert.deepEqual(yawSinCos(YAW_UNITS / 4), [1, -0]);
    assert.deepEqual(yawSinCos(YAW_UNITS / 2), [-0, -1]);
    assert.deepEqual(yawSinCos((3 * YAW_UNITS) / 4), [-1, 0]);
    let maxErr = 0;
    for (let u = 0; u < YAW_UNITS; u++) {
        const r = (u * 2 * Math.PI) / YAW_UNITS;
        const [s, c] = yawSinCos(u);
        maxErr = Math.max(maxErr, Math.abs(s - Math.sin(r)), Math.abs(c - Math.cos(r)));
    }
    assert.ok(maxErr < 2e-15, `yawSinCos tracks Math.sin/cos (max error ${maxErr})`);
    assert.equal(wrapYawUnits(-1), YAW_UNITS - 1);
    assert.equal(yawUnitsFromRadians(Math.PI), YAW_UNITS / 2);
    assert.equal(yawUnitsFromRadians(-Math.PI / 2), (3 * YAW_UNITS) / 4);
    assert.equal(yawUnitsFromRadians(Number.NaN), 0);
}

// ── Input-track codec ────────────────────────────────────────────────────────
{
    const rec = new InputTrackRecorder('classic_red', [123, 4_000_000_000]);
    rec.push(NO_INPUT);
    rec.push(NO_INPUT);
    rec.push({ keys: KEY_FORWARD, yaw: 100, jump: -1, respawn: false });
    rec.push({ keys: KEY_FORWARD, yaw: 100, jump: -1, respawn: false });
    rec.push({ keys: KEY_FORWARD, yaw: 100, jump: 150, respawn: false });
    rec.push({ keys: KEY_FORWARD, yaw: 100, jump: -1, respawn: false });
    rec.push({ keys: KEY_FORWARD | KEY_LEFT, yaw: YAW_UNITS - 3, jump: -1, respawn: true });
    const track = rec.toTrack();
    assert.equal(track.totalSteps, 7);
    assert.deepEqual(track.segments.map((s) => s.frames), [2, 2, 2, 1], 'run-length segments; events open a segment');
    const round = decodeInputTrackString(encodeInputTrackString(track));
    assert.deepEqual(round, track, 'string round trip');
    assert.deepEqual([...trackSteps(round)].map((s) => s.jump), [-1, -1, -1, -1, 150, -1, -1], 'jump only on the first step');
    assert.deepEqual([...trackSteps(round)].map((s) => s.respawn), [false, false, false, false, false, false, true]);

    // Random tracks round-trip byte for byte.
    let seed = 7;
    const rand = (n) => { seed = (seed * 1103515245 + 12345) >>> 0; return seed % n; };
    for (let t = 0; t < 20; t++) {
        const r = new InputTrackRecorder('m', [rand(2 ** 31), rand(2 ** 31)]);
        for (let i = 0; i < 500; i++) {
            r.push({ keys: rand(16), yaw: rand(YAW_UNITS), jump: rand(10) === 0 ? rand(JUMP_CHARGE_STEPS + 1) : -1, respawn: rand(50) === 0 });
        }
        const bytes = encodeInputTrack(r.toTrack());
        assert.deepEqual(decodeInputTrack(bytes), r.toTrack());
    }

    const good = encodeInputTrack(track);
    assert.throws(() => decodeInputTrack(Uint8Array.from([...good, 0])), /trailing/);
    assert.throws(() => decodeInputTrack(good.subarray(0, good.length - 1)), /truncated/);
    const badMagic = Uint8Array.from(good);
    badMagic[0] = 0x58;
    assert.throws(() => decodeInputTrack(badMagic), /magic/);
    assert.throws(() => decodeInputTrackString('m3g1:AAAA'), /prefix/);

    const trimmed = trimTrack(track, 5);
    assert.equal(trimmed.totalSteps, 5);
    assert.deepEqual(trimmed.segments.map((s) => s.frames), [2, 2, 1]);
    assert.deepEqual(decodeInputTrack(encodeInputTrack(trimmed)), trimmed);

    const fromSolution = trackFromSolution([{ frames: 3, keys: ['forward'], yawDeg: 90 }, { frames: 1, keys: ['jump'], jumpCharge: 0.55 }], 'x', [0, 0]);
    assert.deepEqual(fromSolution.segments, [{ frames: 3, keys: KEY_FORWARD, yaw: YAW_UNITS / 4 }, { frames: 1, keys: 0, yaw: 0, jump: 110 }]);
}

// ── Map hash ─────────────────────────────────────────────────────────────────
{
    assert.equal(canonicalJson({ b: 1, a: [1, { d: 2, c: undefined }] }), '{"a":[1,{"d":2}],"b":1}');
    assert.equal(await mapHash({ b: [1, 2, { y: 0.1, x: -3 }], a: 'é', c: null }),
        'dac4b060e6df44fe828a030516a36e14ed64e06ac3131140733198d91b881819', 'golden hash (shared with the backend tests)');
    assert.equal(await mapHash({ a: 1, b: 2 }), await mapHash({ b: 2, a: 1 }), 'key order does not matter');
    assert.notEqual(await mapHash({ a: 1 }), await mapHash({ a: 1.5 }));
}

// ── Run world fingerprint ────────────────────────────────────────────────────
const tutorial = readMap('tutorial');
const tutorialLevel = mapToRuntimeLevel(tutorial, 'json');
{
    const a = await buildRunWorld(tutorialLevel, REF);
    const b = await buildRunWorld(tutorialLevel, REF);
    assert.deepEqual(a.worldHash, b.worldHash, 'same map, same fingerprint');
    const moved = structuredClone(tutorial);
    const zone = moved.zones.find((z) => z.size);
    zone.size.x += 0.001;
    const c = await buildRunWorld(mapToRuntimeLevel(moved, 'json'), REF);
    assert.notDeepEqual(c.worldHash, a.worldHash, 'a resized zone changes the fingerprint');
    assert.deepEqual(worldFingerprint(a.host.world), worldFingerprint(b.host.world), 'marble included: still equal');
}

// ── Live recording → server verification ─────────────────────────────────────
/** Play the tutorial solution through RunSim the way ranked-run.ts does, recording each step. */
async function recordTutorialRun(marble = REF) {
    const world = await buildRunWorld(tutorialLevel, marble);
    const sim = new RunSim(world.host, world.marble, tutorialLevel);
    const rec = new InputTrackRecorder(marble.id, world.worldHash);
    for (const input of trackSteps(trackFromSolution(tutorial.solution.inputs, marble.id, world.worldHash))) {
        sim.step(input);
        rec.push(input);
        if (sim.done) break;
    }
    return { sim, track: rec.toTrack(), final: world.marble.rigidBody.translation() };
}

{
    const live = await recordTutorialRun();
    assert.ok(live.sim.finished, 'tutorial solution finishes under ranked rules');
    const inputs = encodeInputTrackString(live.track);
    const res = await verifyRun({ map: tutorial, marbleId: REF.id, inputs, claimedSteps: live.sim.steps, levelId: 'tutorial' });
    assert.equal(res.ok, true, res.reason ?? '');
    assert.equal(res.steps, live.sim.steps, 'server replay finishes on the same step');
    assert.equal(res.mapHash, await mapHash(tutorial));
    const ghost = decodeReplayString(res.ghost);
    assert.equal(ghost.levelId, 'tutorial');
    assert.ok(ghost.frames.length >= live.sim.steps / 2, 'ghost sampled at 30 Hz');
    const last = ghost.frames[ghost.frames.length - 1];
    assert.ok(Math.abs(last.x - live.final.x) < 0.01 && Math.abs(last.z - live.final.z) < 0.01, 'ghost ends where the live run ended');

    const again = await verifyRun({ map: tutorial, marbleId: REF.id, inputs, levelId: 'tutorial' });
    assert.equal(again.ghost, res.ghost, 'verification is repeatable to the byte');

    // Tampering.
    const claimed = await verifyRun({ map: tutorial, marbleId: REF.id, inputs, claimedSteps: live.sim.steps - 30 });
    assert.match(claimed.reason, /^claimed-steps-mismatch/);
    const short = await verifyRun({ map: tutorial, marbleId: REF.id, inputs: encodeInputTrackString(trimTrack(live.track, live.sim.steps - 20)) });
    assert.match(short.reason, /^did-not-finish/);
    const padded = structuredClone(live.track);
    padded.segments.push({ frames: 60, keys: 0, yaw: 0 });
    padded.totalSteps += 60;
    const early = await verifyRun({ map: tutorial, marbleId: REF.id, inputs: encodeInputTrackString(padded) });
    assert.match(early.reason, /^finished-early/);
    const forged = { ...live.track, worldHash: [1, 2] };
    assert.match((await verifyRun({ map: tutorial, marbleId: REF.id, inputs: encodeInputTrackString(forged) })).reason, /^world-mismatch/);
    assert.match((await verifyRun({ map: tutorial, marbleId: 'classic_blue', inputs })).reason, /^bad-track: recorded with marble/);
    assert.match((await verifyRun({ map: tutorial, marbleId: REF.id, inputs: 'm3i1:!!' })).reason, /^bad-track/);
    const ghostMarble = { ...live.track, marbleId: 'no_such_marble' };
    assert.match((await verifyRun({ map: tutorial, marbleId: 'no_such_marble', inputs: encodeInputTrackString(ghostMarble) })).reason, /^unknown-marble/);

    // A run recorded on an older version of the map is caught by the hash.
    const edited = structuredClone(tutorial);
    edited.name = `${edited.name} (v2)`;
    const onEdited = await verifyRun({ map: edited, marbleId: REF.id, inputs });
    assert.notEqual(onEdited.mapHash, res.mapHash, 'metadata edits change the map hash too');

    const goalless = { ...structuredClone(tutorial), goals: [] };
    assert.match((await verifyRun({ map: goalless, marbleId: REF.id, inputs })).reason, /^no-goal/);
}

// ── A different marble is a different run ───────────────────────────────────
{
    const heavy = marblesInfo.find((m) => m.id === 'classic_green');
    const live = await recordTutorialRun(heavy);
    const res = await verifyRun({ map: tutorial, marbleId: heavy.id, inputs: encodeInputTrackString(live.track) });
    assert.equal(res.finished, live.sim.finished);
    assert.equal(res.steps, live.sim.steps, 'per-marble physics replays exactly');
}

// ── Magnet + rail runs replay with the kernel backend they were recorded on ──
{
    const map = {
        schemaVersion: 2, id: 'kernel_course', name: 'Kernel course', version: '1.0.0',
        spawn: [0, 1, 0],
        goal: { pos: [0, 1, 44], size: [8, 3, 4] },
        camera: { mode: 'follow' },
        zones: [
            { type: 'box', pos: [0, -0.25, 22], size: [12, 0.5, 52] },
            { type: 'magnet', pos: [4, 0.5, 14], strength: 12, radius: 6 },
            { type: 'rail', path: [[0, 0.5, 20], [0, 0.5, 34]], speed: 9 },
        ],
    };
    const level = mapToRuntimeLevel(map, 'json');
    const wasm = createWasmSimKernels(await loadMarblePhysicsWasmForNode());
    const results = {};
    for (const kernels of [JS_SIM_KERNELS, wasm]) {
        const world = await buildRunWorld(level, REF, kernels);
        const sim = new RunSim(world.host, world.marble, level);
        const rec = new InputTrackRecorder(REF.id, world.worldHash, kernels.backend);
        for (let i = 0; i < 1200 && !sim.done; i++) {
            const input = { keys: KEY_FORWARD, yaw: 0, jump: -1, respawn: false };
            sim.step(input);
            rec.push(input);
        }
        assert.ok(sim.finished, `[${kernels.backend}] the kernel course finishes`);
        const res = await verifyRun({ map, marbleId: REF.id, inputs: encodeInputTrackString(rec.toTrack()), claimedSteps: sim.steps });
        assert.equal(res.ok, true, `[${kernels.backend}] ${res.reason}`);
        results[kernels.backend] = { steps: sim.steps, x: world.marble.rigidBody.translation().x };
    }
    // The f32 WASM kernels and the f64 JS reference agree closely but not bitwise;
    // that is why the track records which one drove the run.
    assert.ok(Math.abs(results.js.steps - results.wasm.steps) <= 3, `JS and WASM runs agree closely (${JSON.stringify(results)})`);
}

console.log('test_ranked_runs: ok');
