/**
 * Marble spawning: where each roster slot starts and the body / collider a
 * marble is built with. `MarbleRegistry` (live game, both physics backends),
 * ranked runs, the verifier and the level harness all spawn through
 * `marbleBodySpec`, so a marble is the same rigid body everywhere.
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import type { Vec3 } from './types.ts';

/** Spawn offsets for the player (slot 0) and up to six rivals. */
export const SPAWN_SLOTS: ReadonlyArray<Readonly<Vec3>> = Object.freeze([
    { x: 0, y: 0, z: 0 },
    { x: -1.6, y: 0, z: -0.8 },
    { x: 1.6, y: 0, z: -0.8 },
    { x: -3.2, y: 0, z: -1.6 },
    { x: 3.2, y: 0, z: -1.6 },
    { x: -1.6, y: 0, z: -2.8 },
    { x: 1.6, y: 0, z: -2.8 },
]);

/** Physical fields of a catalog marble (`MarbleInfo`) the sim uses. */
export interface SimMarbleInfo {
    id?: string;
    radius?: number | undefined;
    density?: number | undefined;
    friction?: number | undefined;
    restitution?: number | undefined;
    gravityScale?: number | undefined;
    linearDamping?: number | undefined;
    angularDamping?: number | undefined;
}

/** Start position of roster slot `slot` (bigger marbles start higher so they clear the floor). */
export function spawnPosition(spawn: Vec3, slot: number, radius: number): Vec3 {
    const offset = SPAWN_SLOTS[slot] ?? SPAWN_SLOTS[0]!;
    return { x: spawn.x + offset.x, y: spawn.y + offset.y + Math.max(0, radius - 0.5), z: spawn.z + offset.z };
}

/** Everything that defines a marble's rigid body and ball collider. */
export interface MarbleBodySpec {
    translation: Vec3;
    radius: number;
    /** Continuous collision detection (fast marbles tunnel thin walls without it). */
    ccd: boolean;
    canSleep: boolean;
    gravityScale?: number | undefined;
    linearDamping?: number | undefined;
    angularDamping?: number | undefined;
    restitution: number;
    friction?: number | undefined;
    /** Only when the catalog gives a non-zero density (otherwise Rapier's default). */
    density?: number | undefined;
}

/**
 * The body a marble is spawned as: CCD on and never sleeping (stress ballast
 * opts out), catalog damping / gravity scale, restitution default 0.5,
 * friction and density only when the catalog sets them.
 */
export function marbleBodySpec(
    info: SimMarbleInfo,
    translation: Vec3,
    flags: { ccd?: boolean; canSleep?: boolean } = {},
): MarbleBodySpec {
    return {
        translation: { x: translation.x, y: translation.y, z: translation.z },
        radius: info.radius || 0.5,
        ccd: flags.ccd ?? true,
        canSleep: flags.canSleep ?? false,
        gravityScale: info.gravityScale,
        linearDamping: info.linearDamping,
        angularDamping: info.angularDamping,
        restitution: info.restitution !== undefined ? info.restitution : 0.5,
        friction: info.friction,
        density: info.density || undefined,
    };
}

/** The Rapier constructors spawning needs (either Rapier package). */
export type SimRapierDescs = Pick<typeof RAPIER, 'RigidBodyDesc' | 'ColliderDesc'>;

/** Create the body and collider for `spec` in `world` (main-thread Rapier). */
export function createMarbleBody(
    rapier: SimRapierDescs,
    world: Pick<RAPIER.World, 'createRigidBody' | 'createCollider'>,
    spec: MarbleBodySpec,
): { rigidBody: RAPIER.RigidBody; collider: RAPIER.Collider } {
    const t = spec.translation;
    const desc = rapier.RigidBodyDesc.dynamic()
        .setTranslation(t.x, t.y, t.z)
        .setCanSleep(spec.canSleep)
        .setCcdEnabled(spec.ccd);
    if (spec.gravityScale !== undefined) desc.setGravityScale(spec.gravityScale);
    if (spec.linearDamping !== undefined) desc.setLinearDamping(spec.linearDamping);
    if (spec.angularDamping !== undefined) desc.setAngularDamping(spec.angularDamping);
    const rigidBody = world.createRigidBody(desc);
    const colliderDesc = rapier.ColliderDesc.ball(spec.radius).setRestitution(spec.restitution);
    if (spec.density !== undefined) colliderDesc.setDensity(spec.density);
    if (spec.friction !== undefined) colliderDesc.setFriction(spec.friction);
    const collider = world.createCollider(colliderDesc, rigidBody);
    return { rigidBody, collider };
}
