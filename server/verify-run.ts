/**
 * Server-side run verification (anti-cheat): replay a ranked run's input
 * track in the headless sim and report the official result. The browser
 * records runs with the same `buildRunWorld` + `createRunSim` (the sim in
 * src/sim/), so an honest run replays to the same step count bit for bit.
 *
 * The verifier also generates the run's position ghost (`m3g1:`,
 * replay-codec.ts) from the verified replay; that, not anything the client
 * uploads, is what other players race against.
 *
 * Used by the CLI (server/ghost-verifier.mjs, spawned by the FastAPI backend),
 * the editor's publish check and the tests.
 */
import RAPIER from '@dimforge/rapier3d-compat';
import { mapToRuntimeLevel } from '../src/levels/map-normalize.js';
import { marblesInfo } from '../src/marbles_data.js';
import { initHeadlessRapier } from '../src/game/headless/headless-level.js';
import { MAX_RUN_STEPS, buildRunWorld, createRunSim, fingerprintsEqual } from '../src/game/ranked/run-world.ts';
import { RUN_STEP_HZ, decodeInputTrackString, trackSteps, type InputTrack } from '../src/game/ranked/input-track.ts';
import { mapHash } from '../src/game/ranked/map-hash.ts';
import { JS_SIM_KERNELS, createWasmSimKernels, type SimKernels } from '../src/wasm-bridge.js';
import { loadMarblePhysicsWasmForNode } from './wasm-kernels.mjs';
import { REPLAY_HZ, encodeReplayString, type ReplayFrame } from '../src/game/systems/replay-codec.ts';
import type { MapDefinition } from '../src/types/map.ts';

/**
 * The ranked rules a verified run was replayed under (recorded with it as
 * `verifierVersion`). 2: the ground-jump probe follows gravity (src/sim/rules.ts),
 * which only changes runs with a negative-gravity marble (anti_matter).
 */
export const RANKED_FORMAT_VERSION = 2;

export interface VerifyRequest {
    map: unknown;
    marbleId: string;
    inputs: string;
    claimedSteps?: number | undefined;
    /** Embedded in the generated ghost's header; defaults to map.id. */
    levelId?: string | undefined;
}

export interface VerifyResponse {
    ok: boolean;
    reason: string | null;
    finished: boolean;
    steps: number;
    timeSec: number;
    mapHash: string;
    worldHash: [number, number] | null;
    ghost: string | null;
    verifierVersion: string;
}

let wasmKernels: Promise<SimKernels | null> | null = null;

/** The kernel backend a track was recorded with, loaded under Node. */
async function kernelsFor(backend: InputTrack['kernels']): Promise<SimKernels | null> {
    if (backend === 'js') return JS_SIM_KERNELS;
    wasmKernels ??= loadMarblePhysicsWasmForNode().then((m) => (m ? createWasmSimKernels(m) : null));
    return wasmKernels;
}

export function verifierVersion(): string {
    return `ranked-${RANKED_FORMAT_VERSION}/rapier-${RAPIER.version()}`;
}

/** Position samples per sim step for the generated ghost (60 Hz sim → 30 Hz ghost). */
const STEPS_PER_GHOST_FRAME = Math.max(1, Math.round(RUN_STEP_HZ / REPLAY_HZ));

function frameOf(body: RAPIER.RigidBody, step: number): ReplayFrame {
    const t = body.translation();
    const r = body.rotation();
    const len = Math.hypot(r.x, r.y, r.z, r.w) || 1;
    return { t: step / RUN_STEP_HZ, x: t.x, y: t.y, z: t.z, qx: r.x / len, qy: r.y / len, qz: r.z / len, qw: r.w / len };
}

export async function verifyRun(req: VerifyRequest): Promise<VerifyResponse> {
    await initHeadlessRapier();
    const version = verifierVersion();
    const mapDef = req.map as MapDefinition;
    const hash = await mapHash(req.map);
    const fail = (reason: string, extra: Partial<VerifyResponse> = {}): VerifyResponse => ({
        ok: false, reason, finished: false, steps: 0, timeSec: 0, mapHash: hash, worldHash: null, ghost: null,
        verifierVersion: version, ...extra,
    });

    if (!mapDef || typeof mapDef !== 'object' || !Array.isArray(mapDef.zones)) return fail('bad-map: not a map definition');

    let track: InputTrack;
    try {
        track = decodeInputTrackString(String(req.inputs ?? ''));
    } catch (err) {
        return fail(`bad-track: ${(err as Error).message}`);
    }
    if (track.stepHz !== RUN_STEP_HZ) return fail(`bad-track: step rate ${track.stepHz} Hz (expected ${RUN_STEP_HZ})`);
    if (track.totalSteps < 1) return fail('bad-track: empty');
    if (track.totalSteps > MAX_RUN_STEPS) return fail(`bad-track: ${track.totalSteps} steps exceeds ${MAX_RUN_STEPS}`);
    if (track.marbleId !== req.marbleId) return fail(`bad-track: recorded with marble "${track.marbleId}", submitted as "${req.marbleId}"`);

    const info = marblesInfo.find((m) => m.id === req.marbleId);
    if (!info) return fail(`unknown-marble: "${req.marbleId}"`);

    const level = mapToRuntimeLevel(mapDef, 'json');
    if (!level.goals?.length) return fail('no-goal: map has no goal to finish');

    const kernels = await kernelsFor(track.kernels);
    if (!kernels) return fail('bad-track: recorded with WASM kernels but the verifier has no WASM build');
    const world = await buildRunWorld(level, info, kernels);
    if (!fingerprintsEqual(world.worldHash, track.worldHash)) {
        return fail('world-mismatch: the level built different geometry from the one the run was recorded in '
            + `(client ${track.worldHash.join(':')}, server ${world.worldHash.join(':')})`, { worldHash: world.worldHash });
    }

    const sim = createRunSim(world, level);
    const rb = world.marble.rigidBody;
    const frames: ReplayFrame[] = [frameOf(rb, 0)];
    for (const input of trackSteps(track)) {
        sim.step([input]);
        if (sim.steps % STEPS_PER_GHOST_FRAME === 0 || sim.done) frames.push(frameOf(rb, sim.steps));
        if (sim.done) break;
    }

    const result = {
        finished: sim.finished, steps: sim.steps, timeSec: Number(sim.timeSec.toFixed(4)), worldHash: world.worldHash,
    };
    if (sim.failure) return fail(`non-finite: ${sim.failure}`, result);
    if (!sim.finished) return fail(`did-not-finish: input ran out after ${sim.steps} steps`, result);
    if (sim.steps !== track.totalSteps) {
        return fail(`finished-early: reached the goal at step ${sim.steps} but the track has ${track.totalSteps} steps`, result);
    }
    if (req.claimedSteps !== undefined && req.claimedSteps !== sim.steps) {
        return fail(`claimed-steps-mismatch: claimed ${req.claimedSteps}, replay finished at ${sim.steps}`, result);
    }
    const levelId = req.levelId ?? String(mapDef.id ?? 'map');
    return {
        ok: true, reason: null, ...result, mapHash: hash, ghost: encodeReplayString(frames, levelId), verifierVersion: version,
    };
}
