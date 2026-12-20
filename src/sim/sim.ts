/**
 * The deterministic game simulation: one fixed step at a time, players'
 * commands in, state and events out.
 *
 *   const sim = createSim({ rapier, level, env, players, seed, kernels });
 *   const events = sim.step(commandsByPlayer);   // fixed 1/60 s
 *   sim.hash(); const s = sim.snapshot(); sim.restore(s);
 *
 * The browser (main-thread backend), ranked runs, the server verifier, the
 * level harness and the editor autopilot all step marbles through this class,
 * so each mechanic has one implementation. Rendering, audio, HUD, particles
 * and camera only consume `SimEvent`s and read state.
 *
 * Phase 1 (this module) owns movement, the ground jump, respawn, checkpoints
 * and goals. The level itself (geometry and its behaviours: movers, triggers,
 * gameplay primitives) is still built and advanced by the caller through
 * `SimEnvironment`; that moves in here in phase 2, abilities in phase 3. See
 * docs/architecture/sim.md.
 *
 * Rules: sim time and `sim.rng` only, never `Date.now` / `performance.now` /
 * `Math.random`, and no DOM or Filament imports (tsconfig.sim.json and the
 * ESLint `no-restricted-imports` override enforce it).
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import { jumpChargeFromByte, type SimCommand } from './command.ts';
import { Fingerprint } from './hash.ts';
import { applyGroundJump } from './jump.ts';
import { applyMovement } from './movement.ts';
import { SimRng } from './rng.ts';
import { insideGoal, isFiniteVec, isGrounded, touchesCheckpoint } from './rules.ts';
import { CHECKPOINT_RESPAWN_LIFT, KILL_PLANE_Y, SIM_STEP } from './tuning.ts';
import type { SimCheckpoint, SimGoal, SimKernelTag, SimLevel, SimMarble, SimQueries, Vec3 } from './types.ts';

/** What happened during a step, for the presentation layer (and tests). */
export type SimEvent =
    | { type: 'respawn'; player: number; reason: 'fall' | 'manual' }
    | { type: 'jump'; player: number; charge: number }
    | { type: 'checkpoint'; player: number; index: number }
    | { type: 'goal'; player: number; index: number }
    | { type: 'finish'; player: number; step: number }
    | { type: 'failure'; player: number; reason: string };

/** The world calls the sim makes (hash, snapshot, restore). */
export type SimWorld = Pick<RAPIER.World, 'bodies' | 'takeSnapshot' | 'free'>;

/**
 * The built level the sim steps (phase 1: built by the caller). `advance`
 * runs the level's own behaviours and then `world.step()` for one fixed step.
 */
export interface SimEnvironment {
    readonly world: SimWorld;
    readonly queries: SimQueries;
    readonly checkpoints: ReadonlyArray<SimCheckpoint>;
    advance(dt: number): void;
    /** Level-behaviour state that isn't in the Rapier world (sim time, platform angles…). */
    saveState?(): unknown;
    /**
     * After a restore: adopt `world` (the old one is freed) and re-point every
     * body the level holds at it by handle, then load `state` from `saveState`.
     */
    restoreState?(world: RAPIER.World, state: unknown): void;
    /** Why the level can't be snapshotted (state a snapshot would miss), or null. */
    snapshotBlocker?(): string | null;
}

export interface SimPlayerInit {
    marble: SimMarble;
    /** Ball radius, or a getter when abilities resize the marble. */
    radius: number | (() => number);
}

/** The Rapier package (either build); only `World.restoreSnapshot` is used. */
export type SimRapier = Pick<typeof RAPIER, 'World'>;

export interface SimOptions {
    rapier: SimRapier;
    level: SimLevel;
    env: SimEnvironment;
    /** Player 0 is the local player (a ranked run's marble). */
    players: ReadonlyArray<SimPlayerInit>;
    /** Seeds `sim.rng`. */
    seed?: number;
    /** The MarblePhysics kernel set the level's magnets / rails were pinned to. */
    kernels?: SimKernelTag | null;
    /** Fixed step (s); 1/60 unless a caller's clock runs another rate. */
    dt?: number;
    /** Fail after this many steps (ranked runs: MAX_RUN_STEPS). */
    maxSteps?: number;
}

export class SimPlayer {
    readonly index: number;
    marble: SimMarble;
    private readonly radiusOf: number | (() => number);
    /** Goal indices (into `level.goals`) scored since the last respawn. */
    readonly scored = new Set<number>();
    /** Checkpoint indices (into `env.checkpoints`) reached; never cleared by a respawn. */
    readonly reachedCheckpoints = new Set<number>();
    falls = 0;
    /** The step this player scored every goal, or null. */
    finishStep: number | null = null;
    /**
     * Power-up multipliers the game sets while a speed / jump power-up runs
     * (power-ups become sim state in a later phase). Exactly 1 in ranked runs.
     */
    moveBoost = 1;
    jumpBoost = 1;

    constructor(index: number, init: SimPlayerInit) {
        this.index = index;
        this.marble = init.marble;
        this.radiusOf = init.radius;
    }

    get radius(): number {
        return typeof this.radiusOf === 'number' ? this.radiusOf : this.radiusOf();
    }

    get finished(): boolean {
        return this.finishStep !== null;
    }
}

interface PlayerSnapshot {
    handle: number;
    collider: number | null;
    respawnPos: Vec3;
    scored: number[];
    reached: number[];
    falls: number;
    finishStep: number | null;
    moveBoost: number;
    jumpBoost: number;
}

/** Everything needed to put a sim back to one step (`sim.restore`). */
export interface SimSnapshot {
    readonly steps: number;
    readonly failure: string | null;
    readonly rng: number;
    readonly players: ReadonlyArray<Readonly<PlayerSnapshot>>;
    /** `world.takeSnapshot()`. */
    readonly world: Uint8Array;
    readonly env: unknown;
}

function sortedNumbers(set: ReadonlySet<number>): number[] {
    return [...set].sort((a, b) => a - b);
}

export class Sim {
    readonly rapier: SimRapier;
    readonly level: SimLevel;
    readonly env: SimEnvironment;
    readonly players: SimPlayer[];
    readonly goals: ReadonlyArray<SimGoal>;
    readonly rng: SimRng;
    readonly kernels: SimKernelTag | null;
    readonly dt: number;
    readonly maxSteps: number;
    /** Fixed steps taken. */
    steps = 0;
    /** Set once a run can't finish any more (non-finite pose, step cap). */
    failure: string | null = null;

    constructor(options: SimOptions) {
        this.rapier = options.rapier;
        this.level = options.level;
        this.env = options.env;
        this.players = options.players.map((init, i) => new SimPlayer(i, init));
        this.goals = options.level.goals ?? [];
        this.rng = new SimRng(options.seed ?? 0);
        this.kernels = options.kernels ?? null;
        this.dt = options.dt ?? SIM_STEP;
        this.maxSteps = options.maxSteps ?? Infinity;
    }

    /** Player 0 scored every goal. */
    get finished(): boolean {
        return this.players[0]?.finished ?? false;
    }

    get done(): boolean {
        return this.finished || this.failure !== null;
    }

    /** Simulated seconds stepped. */
    get time(): number {
        return this.steps * this.dt;
    }

    /** Player 0's official time: its finishing step (else the steps so far) × dt. */
    get timeSec(): number {
        return (this.players[0]?.finishStep ?? this.steps) * this.dt;
    }

    /** Held-key impulse scale for one of this sim's steps (exactly 1 at 60 Hz). */
    get stepScale(): number {
        return this.dt === SIM_STEP ? 1 : this.dt * 60;
    }

    /**
     * One fixed step: apply each player's command, advance the level, apply
     * the rules. `commands[i]` drives player i (missing = no input).
     */
    step(commands: ReadonlyArray<Readonly<SimCommand> | null | undefined> = [], events: SimEvent[] = []): SimEvent[] {
        this.applyCommands(commands, events);
        this.env.advance(this.dt);
        this.steps++;
        this.evaluateRules(events);
        return events;
    }

    /**
     * The first half of `step`. Callers that don't own the world step (the
     * physics-worker backend, until phase 4) apply commands here, let the
     * worker step, then call `evaluateRules`.
     */
    applyCommands(
        commands: ReadonlyArray<Readonly<SimCommand> | null | undefined>,
        events: SimEvent[] = [],
        scale = this.stepScale,
    ): SimEvent[] {
        for (const p of this.players) {
            const cmd = commands[p.index];
            if (!cmd) continue;
            if (cmd.respawn) this.respawn(p.index, 'manual', events);
            const body = p.marble.rigidBody;
            applyMovement(body, cmd.keys, cmd.yaw, this.level.movementModel, scale, p.moveBoost);
            if (cmd.jump >= 0 && this.isGrounded(p.index)) {
                const charge = jumpChargeFromByte(cmd.jump);
                applyGroundJump(body, charge, p.jumpBoost);
                events.push({ type: 'jump', player: p.index, charge });
            }
        }
        return events;
    }

    /**
     * Worker backend: `steps` steps' commands went through `applyCommands` and
     * the worker stepped the world; count them and apply the rules once.
     */
    completeExternalSteps(steps: number, events: SimEvent[] = []): SimEvent[] {
        if (steps <= 0) return events;
        this.steps += steps;
        return this.evaluateRules(events);
    }

    /** The second half of `step`: fall respawn, checkpoints, goals, finish. */
    evaluateRules(events: SimEvent[] = []): SimEvent[] {
        const checkpoints = this.env.checkpoints;
        for (const p of this.players) {
            const pos = p.marble.rigidBody.translation();
            if (!isFiniteVec(pos)) {
                this.fail(p.index, `marble position became non-finite at step ${this.steps}`, events);
                continue;
            }
            if (pos.y < KILL_PLANE_Y) {
                this.respawn(p.index, 'fall', events);
                continue;
            }
            if (p.finished) continue;
            const radius = p.radius;
            for (let i = 0; i < checkpoints.length; i++) {
                const cp = checkpoints[i]!;
                if (p.reachedCheckpoints.has(i) || !touchesCheckpoint(cp, pos, radius)) continue;
                p.reachedCheckpoints.add(i);
                p.marble.respawnPos = { x: cp.pos.x, y: cp.pos.y + CHECKPOINT_RESPAWN_LIFT, z: cp.pos.z };
                events.push({ type: 'checkpoint', player: p.index, index: i });
            }
            for (let i = 0; i < this.goals.length; i++) {
                if (p.scored.has(i) || !insideGoal(this.goals[i]!.range, pos)) continue;
                p.scored.add(i);
                events.push({ type: 'goal', player: p.index, index: i });
            }
            if (this.goals.length > 0 && p.scored.size === this.goals.length) {
                p.finishStep = this.steps;
                events.push({ type: 'finish', player: p.index, step: this.steps });
            }
        }
        if (this.steps >= this.maxSteps && !this.done) this.fail(0, `run exceeded ${this.maxSteps} steps`, events);
        return events;
    }

    isGrounded(player = 0): boolean {
        const p = this.players[player];
        return p ? isGrounded(this.env.queries, p.marble.rigidBody, p.radius) : false;
    }

    /** Put a player back at its respawn point (last checkpoint, else spawn), at rest. */
    respawn(player: number, reason: 'fall' | 'manual', events: SimEvent[] = []): void {
        const p = this.players[player];
        if (!p) return;
        const rb = p.marble.rigidBody;
        rb.setTranslation(p.marble.respawnPos ?? p.marble.initialPos, true);
        rb.setLinvel({ x: 0, y: 0, z: 0 }, true);
        rb.setAngvel({ x: 0, y: 0, z: 0 }, true);
        p.scored.clear();
        if (reason === 'fall') p.falls++;
        events.push({ type: 'respawn', player, reason });
    }

    /** Forget every player's progress (level restart); bodies are the caller's to move. */
    resetProgress(): void {
        for (const p of this.players) {
            p.scored.clear();
            p.reachedCheckpoints.clear();
            p.falls = 0;
            p.finishStep = null;
            p.marble.respawnPos = { ...p.marble.initialPos };
        }
        this.steps = 0;
        this.failure = null;
    }

    private fail(player: number, reason: string, events: SimEvent[]): void {
        if (this.failure !== null) return;
        this.failure = reason;
        events.push({ type: 'failure', player, reason });
    }

    /**
     * Hash of the whole simulated state: step count, RNG, every player's rule
     * state and every rigid body's pose and velocity in arena order. Equal
     * hashes on two machines mean bit-equal simulations.
     */
    hash(): string {
        const h = new Fingerprint();
        h.num(this.steps);
        h.num(this.rng.state);
        h.str(this.failure ?? '');
        for (const p of this.players) {
            h.num(p.marble.rigidBody.handle);
            h.vec(p.marble.respawnPos);
            h.floats(sortedNumbers(p.scored));
            h.floats(sortedNumbers(p.reachedCheckpoints));
            h.num(p.falls);
            h.num(p.finishStep ?? -1);
            h.num(p.moveBoost);
            h.num(p.jumpBoost);
        }
        this.env.world.bodies?.forEach((b: RAPIER.RigidBody) => {
            h.num(b.handle);
            h.num(b.bodyType());
            h.vec(b.translation());
            h.quat(b.rotation());
            h.vec(b.linvel());
            h.vec(b.angvel());
        });
        return h.hex();
    }

    /**
     * Capture the sim at this step. Throws when the environment can't be
     * restored exactly (it has no `restoreState`, or state outside the world
     * such as trigger latches, which join the snapshot in phase 2).
     */
    snapshot(): SimSnapshot {
        const blocker = this.env.snapshotBlocker?.() ?? null;
        if (blocker) throw new Error(`sim.snapshot: ${blocker}`);
        if (!this.env.restoreState) throw new Error('sim.snapshot: this environment cannot be restored');
        return {
            steps: this.steps,
            failure: this.failure,
            rng: this.rng.state,
            players: this.players.map((p) => ({
                handle: p.marble.rigidBody.handle,
                collider: p.marble.collider?.handle ?? null,
                respawnPos: { ...p.marble.respawnPos },
                scored: sortedNumbers(p.scored),
                reached: sortedNumbers(p.reachedCheckpoints),
                falls: p.falls,
                finishStep: p.finishStep,
                moveBoost: p.moveBoost,
                jumpBoost: p.jumpBoost,
            })),
            world: this.env.world.takeSnapshot(),
            env: this.env.saveState?.(),
        };
    }

    /**
     * Put the sim back to `snap`. Rapier restores into a new world, so the
     * environment re-points its bodies (by handle) and the old world is freed.
     */
    restore(snap: SimSnapshot): void {
        if (!this.env.restoreState) throw new Error('sim.restore: this environment cannot be restored');
        if (snap.players.length !== this.players.length) throw new Error('sim.restore: snapshot is from another roster');
        const old = this.env.world;
        const world = this.rapier.World.restoreSnapshot(snap.world);
        this.env.restoreState(world, snap.env);
        for (const p of this.players) {
            const s = snap.players[p.index]!;
            p.marble.rigidBody = world.getRigidBody(s.handle);
            if (s.collider !== null) p.marble.collider = world.getCollider(s.collider);
            p.marble.respawnPos = { ...s.respawnPos };
            p.scored.clear();
            for (const i of s.scored) p.scored.add(i);
            p.reachedCheckpoints.clear();
            for (const i of s.reached) p.reachedCheckpoints.add(i);
            p.falls = s.falls;
            p.finishStep = s.finishStep;
            p.moveBoost = s.moveBoost;
            p.jumpBoost = s.jumpBoost;
        }
        this.steps = snap.steps;
        this.failure = snap.failure;
        this.rng.state = snap.rng;
        if (old !== this.env.world) old.free();
    }
}

export function createSim(options: SimOptions): Sim {
    return new Sim(options);
}
