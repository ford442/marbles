/**
 * Build Rapier colliders from a model zone's `bakedCollider`: geometry that
 * the editor or `level:lab --bake` derived from the GLB at author time
 * (src/mesh-tools/bake.ts: welded / simplified trimesh, or V-HACD hulls).
 *
 * This is the only collider path for a baked zone in the game, the headless
 * world (completability harness, ranked runs), the physics worker and the
 * server verifier. They all read the same numbers from the map, so they build
 * byte-identical colliders without running V-HACD or meshoptimizer. The JSON
 * numbers are float32 values, so `Float32Array.from` restores them exactly.
 */
import RAPIER from '@dimforge/rapier3d-compat';
import { quatFromYawPitchRoll } from '../math.ts';
import type { BakedCollider } from '../types/generated/map-schema.ts';
import type { Vec3 } from '../types/geometry.ts';

export type { BakedCollider };

/** Collision groups of every static track piece (same as the unbaked trimesh). */
export const MODEL_COLLISION_GROUPS = 0x00020001;

/** Rapier's FIX_INTERNAL_EDGES (ORIENTED | MERGE_DUPLICATE_VERTICES | edge fix). */
export const TRIMESH_FIX_INTERNAL_EDGES = 144;
/**
 * FIX_INTERNAL_EDGES that also keeps contacts from a triangle's back face.
 * Used for model zones: imported art is often single-sided or inconsistently
 * wound, and a one-sided fix would let a marble through a back-facing wall.
 */
export const TRIMESH_FIX_INTERNAL_EDGES_TWO_SIDED = 656;

/** The world calls this needs (the real `RAPIER.World` or the worker proxy world). */
export interface ColliderWorld {
    createRigidBody(desc: RAPIER.RigidBodyDesc): RAPIER.RigidBody;
    createCollider(desc: RAPIER.ColliderDesc, body?: RAPIER.RigidBody): RAPIER.Collider;
}

export interface BakedColliderOptions {
    friction?: number;
    restitution?: number;
    rotY?: number;
}

/** Problems that would make the bake unusable (shape-level; the schema checks types). */
export function bakedColliderProblems(bake: BakedCollider): string[] {
    const problems: string[] = [];
    if (bake.kind === 'trimesh') {
        const t = bake.trimesh;
        if (!t) problems.push('kind "trimesh" without a trimesh');
        else {
            if (t.vertices.length % 3 !== 0 || t.vertices.length < 9) problems.push('trimesh vertices must be xyz triples (at least 3)');
            if (t.indices.length % 3 !== 0 || t.indices.length === 0) problems.push('trimesh indices must be whole triangles');
            const n = t.vertices.length / 3;
            if (t.indices.some((i) => i >= n)) problems.push('trimesh index out of range');
            if (!t.vertices.every(Number.isFinite)) problems.push('trimesh vertex is not finite');
        }
    } else if (bake.kind === 'hulls') {
        if (!bake.hulls?.length) problems.push('kind "hulls" without hulls');
        bake.hulls?.forEach((h, i) => {
            if (h.vertices.length % 3 !== 0 || h.vertices.length < 12) problems.push(`hull ${i}: vertices must be at least 4 xyz triples`);
            if (!h.vertices.every(Number.isFinite)) problems.push(`hull ${i}: vertex is not finite`);
        });
    }
    return problems;
}

/** The collider descriptors of a bake, in creation order (hull order = bake order). */
export function bakedColliderDescs(bake: BakedCollider): RAPIER.ColliderDesc[] {
    if (bake.kind === 'trimesh' && bake.trimesh) {
        const { vertices, indices, flags } = bake.trimesh;
        return [RAPIER.ColliderDesc.trimesh(Float32Array.from(vertices), Uint32Array.from(indices), flags ?? 0)];
    }
    const descs: RAPIER.ColliderDesc[] = [];
    for (const hull of bake.hulls ?? []) {
        // Rapier recomputes the hull of the baked points: deterministic, and
        // tolerant of V-HACD output that is not perfectly convex in float32.
        const desc = RAPIER.ColliderDesc.convexHull(Float32Array.from(hull.vertices));
        if (desc) descs.push(desc);
    }
    return descs;
}

/**
 * One fixed body at `offset` (yawed by `rotY`) carrying every baked collider.
 * Returns the body, or null when the bake yields no collider.
 */
export function createBakedColliders(
    world: ColliderWorld,
    bake: BakedCollider,
    offset: Vec3,
    { friction = 0.5, restitution, rotY = 0 }: BakedColliderOptions = {},
): RAPIER.RigidBody | null {
    const problems = bakedColliderProblems(bake);
    if (problems.length) {
        console.warn(`[TRACK] bakedCollider ignored: ${problems.join('; ')}`);
        return null;
    }
    const descs = bakedColliderDescs(bake);
    if (!descs.length) return null;
    const q = rotY ? quatFromYawPitchRoll({ yaw: rotY }) : { x: 0, y: 0, z: 0, w: 1 };
    const body = world.createRigidBody(
        RAPIER.RigidBodyDesc.fixed().setTranslation(offset.x, offset.y, offset.z).setRotation(q),
    );
    for (const desc of descs) {
        desc.setFriction(friction);
        if (restitution !== undefined) desc.setRestitution(restitution);
        desc.setCollisionGroups(MODEL_COLLISION_GROUPS);
        world.createCollider(desc, body);
    }
    return body;
}
