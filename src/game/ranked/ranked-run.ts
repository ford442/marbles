/**
 * A ranked run in the browser (lazy chunk).
 *
 * The level is built twice: once by the normal loader (Filament entities, the
 * game's Rapier world) and once by `buildRunWorld` — the exact function the
 * server verifier calls. The run world is the only one the player's physics
 * happens in. The game's level objects (player marble, platforms, dynamic
 * props, v2 kinematics) are re-bound to *read-only* proxies of the run world's
 * bodies: everything that reads them (camera, render sync, audio, HUD, goal
 * scoring) works unchanged, while writes from game code that isn't part of the
 * recorded input — wall rides, ricochets, power-ups, abilities, rewind — are
 * dropped instead of desyncing the run from its server replay.
 *
 * Each fixed step the frame loop's clock decides on (main-thread backend,
 * 60 Hz) calls `step()`: sample the input, `RunSim.step` (shared with the
 * verifier), record it. At the finish the input track is submitted to
 * `/v1/marbles/runs`, where the server replays it before it can rank.
 *
 * Top-N leaderboard ghosts (verifier-generated `m3g1:` replays) race along,
 * sampled at the run's simulated time so they line up step for step.
 */
import { buildRunWorld, type RunWorld } from './run-world.ts';
import { RunSim } from './run-sim.ts';
import {
    InputTrackRecorder, KEY_BACK, KEY_FORWARD, KEY_LEFT, KEY_RIGHT, encodeInputTrackString, quantizeJumpCharge,
    type StepInput,
} from './input-track.ts';
import { YAW_UNITS, yawUnitsFromRadians } from './det-trig.ts';
import { mapHash } from './map-hash.ts';
import type { RankedRunHandle } from './ranked-mode.ts';
import { advanceSimStep } from '../headless/headless-level.js';
import { sampleReplayAtTime } from '../systems/replay-codec.ts';
import { getSimKernels, initMarblePhysicsWasm, type SimKernels } from '../../wasm-bridge.js';
import { marblesInfo } from '../../marbles_data.js';
import { getMapDefinition } from '../../levels/catalog.js';
import { quaternionToMat4 } from '../../math.ts';
import type { RunResult, RaceGhost } from '../network/ranked-api.ts';
import type { ZoneScope } from '../../zone-setup/primitives.ts';
import type { FilamentHandle, FilamentModule } from '../../types/filament.ts';
import type { RuntimeLevel } from '../../types/map.ts';

/** Rapier body / collider methods that mutate state (dropped on game-side proxies). */
const WRITE_METHOD = /^(set|apply|add|reset|lock|enable|wakeUp|sleep|recompute)/;

/**
 * A view of a run-world body for game code: reads pass through, writes are
 * counted and dropped. Only RunSim (which holds the real body) moves it.
 */
export function readOnlyBody<T extends object>(body: T, dropped: { count: number }): T {
    return new Proxy(body, {
        get(target, prop) {
            const value: unknown = Reflect.get(target, prop, target);
            if (typeof value !== 'function') return value;
            if (typeof prop === 'string' && WRITE_METHOD.test(prop)) {
                return () => { dropped.count++; };
            }
            return (value as (...args: unknown[]) => unknown).bind(target);
        },
    });
}

/** Camera modes where held keys move the marble (game-loop/frame-input.ts). */
const MOVE_MODES = new Set(['follow', 'action', 'fpv', 'topdown', 'cinematic', 'side-scroller', 'drone']);
/** Jump charge per 60 Hz step while Space is held (abilities/jump.js charges 0.03 per 1/60 s). */
const JUMP_CHARGE_PER_STEP = 0.03;
const GHOST_COLORS: ReadonlyArray<readonly [number, number, number]> = [
    [1.0, 0.84, 0.0], [0.8, 0.85, 0.9], [0.8, 0.5, 0.2], [0.0, 1.0, 1.0],
];

interface WithBody { rigidBody: unknown }

/** What a ranked run reads and re-binds on the game. */
export interface RankedGameHost {
    keys: Record<string, boolean | undefined>;
    aimYaw: number;
    cameraMode: string;
    playerMarble: (WithBody & { collider?: unknown }) | null;
    movingPlatforms: WithBody[];
    rotatingPlatforms: WithBody[];
    dynamicObjects: WithBody[];
    zoneScope?: ZoneScope | null;
    isChargingJump?: boolean;
    jumpCharge?: number;
    Filament: FilamentModule;
    engine: FilamentHandle;
    scene: FilamentHandle;
    material: FilamentHandle;
    sphereVb: FilamentHandle;
    sphereIb: FilamentHandle;
    showTrickMessage?(text: string, color: string): void;
}

export interface RankedRunOptions {
    marbleId: string;
    /** Leaderboard ghosts to race (0 = none). */
    ghosts?: number;
    /**
     * Submit the finished run to the API (default). Editor playtests record
     * the track as the map's publish solution instead.
     */
    submit?: boolean;
}

/** `marbles:ranked-result` event detail. */
export interface RankedResultDetail {
    levelId: string;
    steps: number;
    timeSec: number;
    marbleId: string;
    /** The run's `m3i1:` input track. */
    inputs: string;
    result: RunResult | null;
}

interface GhostView extends RaceGhost {
    entity: FilamentHandle;
    material: FilamentHandle;
}

type Restore = () => void;

/** Why a level can't be ranked, or null when it can. */
function structureMismatch(game: RankedGameHost, world: RunWorld): string | null {
    const h = world.host;
    const pairs: Array<[string, number, number]> = [
        ['moving platforms', game.movingPlatforms.length, h.movingPlatforms.length],
        ['rotating platforms', game.rotatingPlatforms.length, h.rotatingPlatforms.length],
        ['dynamic props', game.dynamicObjects.length, h.dynamicObjects.length],
        ['v2 kinematics', game.zoneScope?.animated.length ?? 0, h.zoneScope?.animated.length ?? 0],
    ];
    for (const [what, a, b] of pairs) {
        if (a !== b) return `${what}: the game built ${a}, the run world ${b}`;
    }
    return null;
}

export class RankedRun implements RankedRunHandle {
    readonly levelId: string;
    readonly level: RuntimeLevel;
    readonly game: RankedGameHost;
    readonly world: RunWorld;
    readonly sim: RunSim;
    readonly recorder: InputTrackRecorder;
    readonly kernels: SimKernels;
    readonly marbleId: string;
    readonly submitToApi: boolean;
    /** Game-side writes the read-only proxies dropped (diagnostics). */
    readonly dropped = { count: 0 };
    active = true;
    armed = false;
    result: RunResult | null = null;
    private restores: Restore[] = [];
    private ghosts: GhostView[] = [];
    private charging = false;
    private chargeSteps = 0;
    private pendingJump = -1;
    private pendingRespawn = false;
    private submitted = false;
    private readonly onKeyDown: (e: KeyboardEvent) => void;
    private readonly onKeyUp: (e: KeyboardEvent) => void;
    /** `?rankedScript=1`: tests drive steps through `globalThis.__marblesRankedInput`. */
    private readonly scripted: boolean;

    constructor(game: RankedGameHost, level: RuntimeLevel, levelId: string, world: RunWorld, marbleId: string, submitToApi = true) {
        this.game = game;
        this.submitToApi = submitToApi;
        this.level = level;
        this.levelId = levelId;
        this.world = world;
        this.kernels = world.kernels;
        this.marbleId = marbleId;
        this.sim = new RunSim(world.host, world.marble, level);
        this.recorder = new InputTrackRecorder(marbleId, world.worldHash, world.kernels.backend);
        this.scripted = typeof location !== 'undefined' && new URLSearchParams(location.search).get('rankedScript') === '1';
        this.onKeyDown = (e) => {
            if (e.code !== 'Space' || e.repeat || this.sim.done) return;
            if (this.sim.isGrounded()) {
                this.charging = true;
                this.chargeSteps = 0;
                this.game.isChargingJump = true;
                this.game.jumpCharge = 0;
            }
        };
        this.onKeyUp = (e) => {
            if (e.code !== 'Space' || !this.charging) return;
            this.charging = false;
            this.game.isChargingJump = false;
            this.pendingJump = quantizeJumpCharge(Math.min(1, this.chargeSteps * JUMP_CHARGE_PER_STEP));
        };
    }

    get finished(): boolean {
        return this.sim.finished;
    }

    get timeSec(): number {
        return this.sim.timeSec;
    }

    get simTime(): number {
        return this.world.host.simTime;
    }

    /** Point the game's level objects at read-only views of the run world. */
    bind(): void {
        const h = this.world.host;
        const swap = <T extends object, K extends keyof T>(obj: T, key: K, value: T[K]) => {
            const original = obj[key];
            obj[key] = value;
            this.restores.push(() => { obj[key] = original; });
        };
        const view = <T extends object>(body: T): T => readOnlyBody(body, this.dropped);
        this.game.movingPlatforms.forEach((p, i) => swap(p, 'rigidBody', view(h.movingPlatforms[i]!.rigidBody)));
        this.game.rotatingPlatforms.forEach((p, i) => swap(p, 'rigidBody', view(h.rotatingPlatforms[i]!.rigidBody)));
        this.game.dynamicObjects.forEach((o, i) => swap(o, 'rigidBody', view(h.dynamicObjects[i]!.rigidBody)));
        this.game.zoneScope?.animated.forEach((a, i) => swap(a, 'body', view(h.zoneScope!.animated[i]!.body)));
        const player = this.game.playerMarble;
        if (player) {
            // Park the game-world marble (it stays in that world, so cleanup
            // removes it as usual) and hand game code the run marble.
            const parked = player.rigidBody as { setEnabled?(on: boolean): void };
            parked.setEnabled?.(false);
            this.restores.push(() => parked.setEnabled?.(true));
            swap(player, 'rigidBody', view(this.world.marble.rigidBody));
            swap(player, 'collider', view(this.world.marble.collider));
        }
        window.addEventListener('keydown', this.onKeyDown, true);
        window.addEventListener('keyup', this.onKeyUp, true);
    }

    arm(): void {
        this.armed = true;
        if (this.ghosts.length) {
            const names = this.ghosts.map((g) => `#${g.rank} ${g.displayName} ${g.timeSec.toFixed(2)}s`).join(' · ');
            this.game.showTrickMessage?.(`Racing ${names}`, '#7fffd4');
        }
    }

    requestRespawn(): void {
        if (this.armed && !this.sim.done) this.pendingRespawn = true;
    }

    private sampleInput(): StepInput {
        const scripted = this.scripted
            ? (globalThis as { __marblesRankedInput?: (step: number) => StepInput | null }).__marblesRankedInput?.(this.sim.steps)
            : null;
        if (scripted) return scripted;
        const k = this.game.keys;
        let keys = 0;
        if (MOVE_MODES.has(this.game.cameraMode)) {
            if (k['ArrowUp'] || k['KeyW']) keys |= KEY_FORWARD;
            if (k['ArrowDown'] || k['KeyS']) keys |= KEY_BACK;
            if (k['ArrowLeft'] || k['KeyA']) keys |= KEY_LEFT;
            if (k['ArrowRight'] || k['KeyD']) keys |= KEY_RIGHT;
        }
        // Side-scroller locks forward to −X (frame-input.ts), i.e. three quarters of a turn.
        const yaw = this.game.cameraMode === 'side-scroller' ? (3 * YAW_UNITS) / 4 : yawUnitsFromRadians(this.game.aimYaw);
        if (this.charging) this.chargeSteps++;
        const jump = this.pendingJump;
        this.pendingJump = -1;
        const respawn = this.pendingRespawn;
        this.pendingRespawn = false;
        return { keys, yaw, jump, respawn };
    }

    step(): void {
        if (!this.active || !this.armed) return;
        if (this.sim.done) {
            // After the finish the world keeps rolling for the camera; nothing is recorded.
            advanceSimStep(this.world.host);
            return;
        }
        const input = this.sampleInput();
        this.sim.step(input);
        this.recorder.push(input);
        if (this.sim.finished && !this.submitted) {
            this.submitted = true;
            void this.submit();
        }
    }

    /** The run's input track as submitted (`m3i1:`). */
    inputTrack(): string {
        return encodeInputTrackString(this.recorder.toTrack());
    }

    private async submit(): Promise<void> {
        const inputs = this.inputTrack();
        const def = getMapDefinition(this.levelId);
        const debug = globalThis as { __marblesRanked?: unknown };
        debug.__marblesRanked = {
            levelId: this.levelId, steps: this.sim.steps, timeSec: this.sim.timeSec, inputs,
            worldHash: this.world.worldHash, kernels: this.kernels.backend, droppedWrites: this.dropped.count, result: null,
        };
        let result: RunResult | null;
        if (!this.submitToApi) {
            result = null;
        } else if (!def) {
            result = { status: 'error', reason: 'This level has no map definition to rank against.' };
        } else {
            const { submitRun } = await import('../network/ranked-api.ts');
            result = await submitRun({
                levelId: this.levelId, mapHash: await mapHash(def), marbleId: this.marbleId,
                inputs, claimedSteps: this.sim.steps,
            });
        }
        this.result = result;
        (debug.__marblesRanked as { result: RunResult | { status: 'recorded' } }).result = result ?? { status: 'recorded' };
        const detail: RankedResultDetail = {
            levelId: this.levelId, steps: this.sim.steps, timeSec: this.sim.timeSec, marbleId: this.marbleId, inputs, result,
        };
        window.dispatchEvent(new CustomEvent('marbles:ranked-result', { detail }));
        if (!result) {
            this.game.showTrickMessage?.(`Solution recorded: ${this.sim.timeSec.toFixed(2)}s`, '#7fffd4');
            return;
        }
        const message = result.status === 'verified'
            ? `Verified ${result.timeSec?.toFixed(2) ?? this.sim.timeSec.toFixed(2)}s${result.rank ? ` — #${result.rank}` : ''}`
            : result.status === 'pending' ? 'Run saved — verification pending'
                : `Not ranked: ${result.reason ?? result.status}`;
        this.game.showTrickMessage?.(message, result.status === 'verified' ? '#7fffd4' : '#ffb347');
    }

    async loadGhosts(count: number): Promise<void> {
        if (count <= 0) return;
        const { fetchRaceGhosts } = await import('../network/ranked-api.ts');
        const ghosts = await fetchRaceGhosts(this.levelId, count);
        if (!this.active) return;
        const g = this.game;
        ghosts.forEach((ghost, i) => {
            const entity = g.Filament.EntityManager.get().create();
            const material = g.material.createInstance();
            material.setColor3Parameter('baseColor', g.Filament.RgbType.sRGB, [...(GHOST_COLORS[Math.min(i, GHOST_COLORS.length - 1)]!)]);
            material.setFloatParameter('roughness', 0.15);
            g.Filament.RenderableManager.Builder(1)
                .boundingBox({ center: [0, 0, 0], halfExtent: [0.5, 0.5, 0.5] })
                .material(0, material)
                .geometry(0, g.Filament['RenderableManager$PrimitiveType'].TRIANGLES, g.sphereVb, g.sphereIb)
                .receiveShadows(false)
                .castShadows(false)
                .build(g.engine, entity);
            g.scene.addEntity(entity);
            this.ghosts.push({ ...ghost, entity, material });
        });
    }

    /** Ghosts sit at their pose for the run's elapsed (simulated) time. */
    tickGhosts(): void {
        if (!this.ghosts.length) return;
        const tcm = this.game.engine.getTransformManager();
        const t = this.sim.timeSec;
        for (const ghost of this.ghosts) {
            const f = sampleReplayAtTime(ghost.frames, t);
            if (!f) continue;
            tcm.setTransform(tcm.getInstance(ghost.entity), quaternionToMat4({ x: f.x, y: f.y, z: f.z }, { x: f.qx, y: f.qy, z: f.qz, w: f.qw }));
        }
    }

    syncVisuals(zoneScope: ZoneScope | null | undefined, setTransform: Parameters<ZoneScope['syncVisuals']>[0]): void {
        if (!zoneScope) return;
        zoneScope.time = this.world.host.zoneScope?.time ?? 0;
        zoneScope.syncVisuals(setTransform);
    }

    dispose(): void {
        if (!this.active) return;
        this.active = false;
        window.removeEventListener('keydown', this.onKeyDown, true);
        window.removeEventListener('keyup', this.onKeyUp, true);
        for (const restore of this.restores.reverse()) restore();
        this.restores = [];
        const g = this.game;
        for (const ghost of this.ghosts) {
            g.scene.remove(ghost.entity);
            g.engine.destroyMaterialInstance(ghost.material);
            g.engine.destroyEntity(ghost.entity);
            g.Filament.EntityManager.get().destroy(ghost.entity);
        }
        this.ghosts = [];
        this.world.host.world.free();
    }
}

/**
 * Build the run world for a freshly loaded level and take over the player's
 * physics. Resolves to null (and the level plays unranked) when the level
 * can't be ranked here.
 */
export async function startRankedRun(
    game: RankedGameHost,
    level: RuntimeLevel,
    levelId: string,
    options: RankedRunOptions,
): Promise<RankedRun | null> {
    if (!level.goals?.length) {
        console.info('[RANKED] Level has no goal; playing unranked.');
        return null;
    }
    // Settle the MarblePhysics backend first: the kernels are pinned for the
    // whole run and recorded in its track.
    await initMarblePhysicsWasm();
    const kernels = getSimKernels();
    const info = marblesInfo.find((m) => m.id === options.marbleId) ?? marblesInfo[0]!;
    const world = await buildRunWorld(level, info, kernels);
    const mismatch = structureMismatch(game, world);
    if (mismatch) {
        console.warn(`[RANKED] ${levelId} can't be ranked (${mismatch}); playing unranked.`);
        world.host.world.free();
        game.showTrickMessage?.('This level can’t be ranked yet', '#ffb347');
        return null;
    }
    const run = new RankedRun(game, level, levelId, world, info.id, options.submit ?? true);
    run.bind();
    void run.loadGhosts(options.ghosts ?? 0);
    console.info(`[RANKED] ${levelId}: ${info.id}, ${kernels.backend} kernels, world ${world.worldHash.join(':')}`);
    return run;
}
