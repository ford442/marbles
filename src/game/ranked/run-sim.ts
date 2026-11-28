/**
 * One fixed step of a ranked run: apply the step's input to the run marble,
 * advance the level (`advanceSimStep`, shared with the completability
 * harness), then apply the rules the game applies to the player — fall
 * respawn, checkpoints, goals. The browser (ranked-run.ts) and the server
 * verifier (server/ghost-verifier.mjs) call exactly this, so the official time
 * is the step count at which `finished` became true, reproduced bit for bit.
 *
 * Movement mirrors game-loop/frame-input.ts (aim-relative impulses from
 * `moveImpulsePerStep`, not mass-scaled under movement model 1); the jump
 * mirrors abilities/jump.js `releaseJump` for a ground jump. Abilities,
 * power-ups and rivals are off in ranked runs: none of them is part of the
 * recorded input.
 */
import { advanceSimStep, isFiniteVec, KILL_PLANE_Y } from '../headless/headless-level.js';
import { applyVelocityChange } from '../systems/body-impulse.ts';
import { DEFAULT_FIXED_STEP } from '../systems/fixed-step-clock.ts';
import { JUMP_DV_MAX, JUMP_DV_MIN } from '../../abilities/movement-tuning.js';
import { moveImpulsePerStep } from '../movement-model.js';
import { yawSinCos } from './det-trig.ts';
import {
    KEY_BACK, KEY_FORWARD, KEY_LEFT, KEY_RIGHT, jumpChargeFromByte, type StepInput,
} from './input-track.ts';
import type { RunCheckpoint, RunHost, RunMarble } from './run-world.ts';
import type { RuntimeLevel } from '../../types/map.ts';
import type { Vec3 } from '../../types/geometry.ts';

/** Longest run the verifier will replay (15 min at 60 Hz). */
export const MAX_RUN_STEPS = 60 * 60 * 15;
export const RUN_STEP = DEFAULT_FIXED_STEP;

const DOWN = { x: 0, y: -1, z: 0 };

export interface RunSimHooks {
    /** A checkpoint (index into host.checkpoints) was reached for the first time. */
    onCheckpoint?(index: number, checkpoint: RunCheckpoint): void;
    /** The marble was put back at its respawn point (fall or manual). */
    onRespawn?(reason: 'fall' | 'manual'): void;
    /** Every goal has been scored; `steps` is the official run length. */
    onFinish?(steps: number): void;
}

type GoalRange = { id?: number; range: { x: readonly [number, number]; y: readonly [number, number]; z: readonly [number, number] } };

/** Strictly inside, like game-logic/core.ts goal scoring. */
function insideGoal(goal: GoalRange, p: Vec3): boolean {
    const r = goal.range;
    return p.x > r.x[0] && p.x < r.x[1] && p.y > r.y[0] && p.y < r.y[1] && p.z > r.z[0] && p.z < r.z[1];
}

/** Sphere vs checkpoint box, like game-logic/core.ts. */
function touchesCheckpoint(cp: RunCheckpoint, p: Vec3, radius: number): boolean {
    return p.x + radius > cp.pos.x - cp.halfExtents.x && p.x - radius < cp.pos.x + cp.halfExtents.x
        && p.z + radius > cp.pos.z - cp.halfExtents.z && p.z - radius < cp.pos.z + cp.halfExtents.z
        && p.y + radius > cp.pos.y - cp.halfExtents.y && p.y - radius < cp.pos.y + cp.halfExtents.y;
}

export class RunSim {
    readonly host: RunHost;
    readonly marble: RunMarble;
    readonly level: RuntimeLevel;
    readonly hooks: RunSimHooks;
    readonly goals: GoalRange[];
    /** Steps taken so far. */
    steps = 0;
    finished = false;
    /** Set when the run can no longer finish (non-finite pose, step cap). */
    failure: string | null = null;
    readonly scored = new Set<number>();
    readonly reachedCheckpoints = new Set<number>();
    falls = 0;

    constructor(host: RunHost, marble: RunMarble, level: RuntimeLevel, hooks: RunSimHooks = {}) {
        this.host = host;
        this.marble = marble;
        this.level = level;
        this.hooks = hooks;
        this.goals = (level.goals ?? []) as GoalRange[];
    }

    get done(): boolean {
        return this.finished || this.failure !== null;
    }

    get timeSec(): number {
        return this.steps * RUN_STEP;
    }

    isGrounded(): boolean {
        const p = this.marble.rigidBody.translation();
        const hit = this.host.physicsQueries.castRay(p, DOWN, this.marble.radius + 0.2, {
            excludeBody: this.marble.rigidBody, excludeSensors: true,
        });
        return Boolean(hit);
    }

    respawn(reason: 'fall' | 'manual'): void {
        const rb = this.marble.rigidBody;
        rb.setTranslation(this.marble.respawnPos ?? this.marble.initialPos, true);
        rb.setLinvel({ x: 0, y: 0, z: 0 }, true);
        rb.setAngvel({ x: 0, y: 0, z: 0 }, true);
        this.scored.clear();
        if (reason === 'fall') this.falls++;
        this.hooks.onRespawn?.(reason);
    }

    /** Apply one step's input, advance the world, then the run rules. */
    step(input: StepInput): void {
        if (this.done) return;
        const rb = this.marble.rigidBody;
        if (input.respawn) this.respawn('manual');

        const k = moveImpulsePerStep(this.level.movementModel as number | undefined, rb.mass());
        const [s, c] = yawSinCos(input.yaw);
        // frame-input.ts: forward = (sin, cos); "right" = yaw − 90° = (−cos, sin);
        // the left key pushes along "right", the right key against it.
        let ix = 0;
        let iz = 0;
        if (input.keys & KEY_FORWARD) { ix += s * k; iz += c * k; }
        if (input.keys & KEY_BACK) { ix -= s * k; iz -= c * k; }
        if (input.keys & KEY_LEFT) { ix -= c * k; iz += s * k; }
        if (input.keys & KEY_RIGHT) { ix += c * k; iz -= s * k; }
        if (ix !== 0 || iz !== 0) rb.applyImpulse({ x: ix, y: 0, z: iz }, true);

        if (input.jump >= 0 && this.isGrounded()) {
            const dv = JUMP_DV_MIN + jumpChargeFromByte(input.jump) * (JUMP_DV_MAX - JUMP_DV_MIN);
            const gravityDir = rb.gravityScale() < 0 ? -1 : 1;
            applyVelocityChange(rb, { x: 0, y: dv * gravityDir, z: 0 });
        }

        advanceSimStep(this.host, RUN_STEP);
        this.steps++;
        this.afterStep();
    }

    private afterStep(): void {
        const p = this.marble.rigidBody.translation();
        if (!isFiniteVec(p)) {
            this.failure = `marble position became non-finite at step ${this.steps}`;
            return;
        }
        if (p.y < KILL_PLANE_Y) {
            this.respawn('fall');
        } else {
            const checkpoints = this.host.checkpoints ?? [];
            for (let i = 0; i < checkpoints.length; i++) {
                const cp = checkpoints[i]!;
                if (this.reachedCheckpoints.has(i) || !touchesCheckpoint(cp, p, this.marble.radius)) continue;
                this.reachedCheckpoints.add(i);
                this.marble.respawnPos = { x: cp.pos.x, y: cp.pos.y + 1.0, z: cp.pos.z };
                this.hooks.onCheckpoint?.(i, cp);
            }
            for (let i = 0; i < this.goals.length; i++) {
                if (insideGoal(this.goals[i]!, p)) this.scored.add(i);
            }
            if (this.goals.length > 0 && this.scored.size === this.goals.length) {
                this.finished = true;
                this.hooks.onFinish?.(this.steps);
                return;
            }
        }
        if (this.steps >= MAX_RUN_STEPS) this.failure = `run exceeded ${MAX_RUN_STEPS} steps`;
    }
}
