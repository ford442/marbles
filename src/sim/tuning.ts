/**
 * Gameplay constants the sim and the abilities share. Jump-family tuning is
 * expressed as velocity changes (m/s), so every marble jumps the same height
 * regardless of mass (marble masses span ~0.05 to ~140 000); `applyVelocityChange`
 * in body.ts turns them into impulses.
 *
 * Changing anything the ranked rules read (step, impulse, jump Δv, kill plane,
 * ground probe, checkpoint lift) changes every recorded run: it needs a ranked
 * format/epoch bump and re-recorded level solutions.
 */

/** One fixed step: the sim, ranked runs, the verifier and the harness all run at 60 Hz. */
export const SIM_STEP = 1 / 60;
export const SIM_STEP_HZ = 60;

/** Legacy impulse per 1/60 s step for a held movement key. */
export const BASE_MOVE_IMPULSE = 0.5;

/** Mass of the reference marble (radius 0.5, density 1.5): ρ·4/3·π·r³. */
export const REFERENCE_MASS = 1.5 * (4 / 3) * Math.PI * 0.5 ** 3;

/** Ground jump Δv when released uncharged. */
export const JUMP_DV_MIN = 4.0;
/** Ground jump Δv at full charge. */
export const JUMP_DV_MAX = 10.0;
/** Mid-air double jump Δv (added after cancelling any fall speed). */
export const DOUBLE_JUMP_DV = 6.0;
/** Wall launch: up along gravity, out along the wall normal, forward along aim. */
export const WALL_LAUNCH_DV = { up: 7.0, push: 6.0, forward: 4.0 } as const;

/** Marbles below this height respawn. */
export const KILL_PLANE_Y = -20;

/** A marble is grounded when a ray straight down hits within radius + this. */
export const GROUND_PROBE = 0.2;

/** A checkpoint respawns the marble this far above its centre. */
export const CHECKPOINT_RESPAWN_LIFT = 1.0;
