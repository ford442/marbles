/**
 * Shapes the sim works on. Everything here is structural, so a Rapier body
 * from either package (`@dimforge/rapier3d` in the browser, `-compat` in
 * Node) or a physics-worker proxy satisfies it without the sim importing a
 * runtime. The sim never imports the DOM or Filament (see tsconfig.sim.json).
 */
import type RAPIER from '@dimforge/rapier3d-compat';

export interface Vec3 {
    x: number;
    y: number;
    z: number;
}

/** A goal volume: strictly inside on every axis counts. */
export interface GoalRange {
    x: readonly [number, number];
    y: readonly [number, number];
    z: readonly [number, number];
}

export interface SimGoal {
    id?: unknown;
    range: GoalRange;
}

/** A checkpoint box, as checkpoint zones push it (zones/methods/interactive-creation.ts). */
export interface SimCheckpoint {
    pos: Vec3;
    halfExtents: Vec3;
}

/** The part of a level definition the sim reads. */
export interface SimLevel {
    goals?: ReadonlyArray<SimGoal> | null | undefined;
    /** Held-key movement model (`movement.ts`); absent = 1. */
    movementModel?: number | null | undefined;
}

/** The rigid-body calls the sim makes on a marble. */
export type SimBody = Pick<RAPIER.RigidBody,
    | 'handle' | 'translation' | 'rotation' | 'linvel' | 'angvel' | 'mass' | 'gravityScale'
    | 'setTranslation' | 'setLinvel' | 'setAngvel' | 'applyImpulse'>;

/**
 * A marble the sim drives. The game's `MarbleObject`, the headless harness
 * marble and the ranked run marble all have this shape; the sim writes
 * `respawnPos` (checkpoints) and, on `restore()`, `rigidBody` / `collider`.
 */
export interface SimMarble {
    rigidBody: SimBody;
    collider?: { readonly handle: number } | null | undefined;
    initialPos: Vec3;
    respawnPos: Vec3;
}

/** Scene queries (`GamePhysicsQueries` / `RapierPhysicsQueries` satisfy this). */
export interface SimQueries {
    castRay(
        origin: Vec3,
        dir: Vec3,
        maxToi: number,
        opts?: { excludeBody?: { readonly handle: number } | null | undefined; excludeSensors?: boolean | undefined },
    ): unknown;
}

/** The kernel set magnets and rails use (`SimKernels` in wasm-bridge.js); recorded, not called, here. */
export interface SimKernelTag {
    readonly backend: 'js' | 'wasm';
}
