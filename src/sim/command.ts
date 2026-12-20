/**
 * The command a player gives the sim for one fixed step: held movement keys,
 * the aim (quantised yaw units, det-trig.ts), and the one-shot events of that
 * step. The live game, ranked runs (which record exactly these as the `m3i1:`
 * input track) and the verifier all feed the sim this struct.
 */
import { yawUnitsFromDegrees } from './det-trig.ts';

export const KEY_FORWARD = 1;
export const KEY_BACK = 2;
export const KEY_LEFT = 4;
export const KEY_RIGHT = 8;
export const KEY_MASK = 0x0f;

/** One fixed step of player input. */
export interface SimCommand {
    /** Held movement keys (KEY_* bits). */
    keys: number;
    /** Aim in yaw units (det-trig.ts). */
    yaw: number;
    /** Ground jump released this step with this charge (0–JUMP_CHARGE_STEPS), or -1. */
    jump: number;
    /** Manual respawn requested this step. */
    respawn: boolean;
}

export const NO_COMMAND: Readonly<SimCommand> = Object.freeze({ keys: 0, yaw: 0, jump: -1, respawn: false });

/** Jump charge resolution: 1/200, so the 0.05 steps authored solutions use stay exact. */
export const JUMP_CHARGE_STEPS = 200;

/** Charge a held jump gains per fixed step (full after ~34 steps). */
export const JUMP_CHARGE_PER_STEP = 0.03;

/** Jump charge 0–1 → command byte. */
export function quantizeJumpCharge(charge: number): number {
    if (!Number.isFinite(charge)) return JUMP_CHARGE_STEPS;
    return Math.round(Math.min(Math.max(charge, 0), 1) * JUMP_CHARGE_STEPS);
}

/** Command byte → jump charge 0–1 (what the sim applies). */
export function jumpChargeFromByte(byte: number): number {
    return Math.min(Math.max(byte, 0), JUMP_CHARGE_STEPS) / JUMP_CHARGE_STEPS;
}

/** A map `solution` segment (authored, autopilot or level-lab recorded; float `yawDeg`). */
export interface SolutionSegment {
    frames: number;
    keys?: readonly string[] | undefined;
    yawDeg?: number | undefined;
    jumpCharge?: number | undefined;
}

const SOLUTION_KEY_BITS: Readonly<Record<string, number>> = Object.freeze({
    forward: KEY_FORWARD, back: KEY_BACK, left: KEY_LEFT, right: KEY_RIGHT,
});

/**
 * The command a `solution` segment holds on its first step (later steps are
 * the same without the jump). Yaw is quantised to the nearest unit, so whole
 * and 1/16° aims are exact; a jump without `jumpCharge` is a full charge.
 */
export function solutionSegmentCommand(seg: SolutionSegment): SimCommand {
    const keys = (seg.keys ?? []).reduce((bits, k) => bits | (SOLUTION_KEY_BITS[k] ?? 0), 0);
    const jump = seg.keys?.includes('jump') ? quantizeJumpCharge(seg.jumpCharge ?? 1) : -1;
    return { keys, yaw: yawUnitsFromDegrees(seg.yawDeg ?? 0), jump, respawn: false };
}
