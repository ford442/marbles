/**
 * The local player's sim command, one per fixed step.
 *
 * Held keys and the aim are sampled when the step runs; the ground-jump
 * charge counts steps, and a released jump or a manual respawn waits here
 * until the next step consumes it. The live game (`game.sim`), a ranked run
 * (which records exactly these commands as its `m3i1:` track) and Party Race
 * all read the player's input through this one source, so a step's input
 * means the same thing in all of them. See docs/architecture/sim.md.
 */
import {
    JUMP_CHARGE_PER_STEP, KEY_BACK, KEY_FORWARD, KEY_LEFT, KEY_RIGHT, quantizeJumpCharge, type SimCommand,
} from '../../sim/command.ts';
import { YAW_UNITS, yawUnitsFromRadians } from '../../sim/det-trig.ts';

/** Camera modes where held arrow / WASD keys move the marble (orbit mode turns the camera instead). */
export const MOVE_CAMERA_MODES: ReadonlySet<string> = new Set([
    'follow', 'action', 'fpv', 'topdown', 'cinematic', 'side-scroller', 'drone',
]);

/** Side-scroller locks "forward" to −X: three quarters of a turn. */
const SIDE_SCROLLER_YAW = (3 * YAW_UNITS) / 4;

/** What the command source reads and writes (HUD charge meter) on the game. */
export interface PlayerCommandHost {
    keys: Record<string, boolean | undefined>;
    aimYaw: number;
    cameraMode: string;
    isChargingJump: boolean;
    jumpCharge: number;
}

/** KEY_* bits for the movement keys held in `keys` (none outside the move camera modes). */
export function heldMoveKeys(keys: Readonly<Record<string, boolean | undefined>>, cameraMode: string): number {
    if (!MOVE_CAMERA_MODES.has(cameraMode)) return 0;
    let bits = 0;
    if (keys['ArrowUp'] || keys['KeyW']) bits |= KEY_FORWARD;
    if (keys['ArrowDown'] || keys['KeyS']) bits |= KEY_BACK;
    if (keys['ArrowLeft'] || keys['KeyA']) bits |= KEY_LEFT;
    if (keys['ArrowRight'] || keys['KeyD']) bits |= KEY_RIGHT;
    return bits;
}

/** The aim movement is relative to, in yaw units. */
export function moveYawUnits(cameraMode: string, aimYaw: number): number {
    return cameraMode === 'side-scroller' ? SIDE_SCROLLER_YAW : yawUnitsFromRadians(aimYaw);
}

export class PlayerCommandSource {
    declare game: PlayerCommandHost;
    private charging = false;
    private chargeSteps = 0;
    private pendingJump = -1;
    private pendingRespawn = false;

    constructor(game: PlayerCommandHost) {
        this.game = game;
    }

    /** A ground-jump charge is being held. */
    get isCharging(): boolean {
        return this.charging;
    }

    /** Start charging a ground jump (the caller checked the marble is grounded). */
    beginJumpCharge(): void {
        this.charging = true;
        this.chargeSteps = 0;
        this.game.isChargingJump = true;
        this.game.jumpCharge = 0;
    }

    /**
     * Release the charge: the next step's command carries the jump, which the
     * sim applies if the marble is grounded then. Returns whether one was queued.
     */
    releaseJumpCharge(): boolean {
        if (!this.charging) return false;
        this.charging = false;
        this.game.isChargingJump = false;
        this.pendingJump = quantizeJumpCharge(Math.min(1, this.chargeSteps * JUMP_CHARGE_PER_STEP));
        return true;
    }

    /** Drop a held or just-released ground-jump charge (respawn, ability reset). */
    cancelJumpCharge(): void {
        this.charging = false;
        this.chargeSteps = 0;
        this.pendingJump = -1;
    }

    /** Respawn at the last checkpoint on the next step. */
    requestRespawn(): void {
        this.pendingRespawn = true;
    }

    /** Drop any charge and pending one-shots (level load / clear). */
    reset(): void {
        this.cancelJumpCharge();
        this.pendingRespawn = false;
    }

    /** The command for the step about to run; consumes the pending one-shots. */
    next(): SimCommand {
        const g = this.game;
        const keys = heldMoveKeys(g.keys, g.cameraMode);
        const yaw = moveYawUnits(g.cameraMode, g.aimYaw);
        if (this.charging) {
            this.chargeSteps++;
            g.jumpCharge = Math.min(1, this.chargeSteps * JUMP_CHARGE_PER_STEP);
        }
        const jump = this.pendingJump;
        this.pendingJump = -1;
        const respawn = this.pendingRespawn;
        this.pendingRespawn = false;
        return { keys, yaw, jump, respawn };
    }
}
