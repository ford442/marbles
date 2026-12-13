// @ts-check
/**
 * `model` zones (GLB tracks), the part that ships in the entry chunk: baked
 * colliders (built synchronously, so collider creation order is identical in
 * every build), the headless path, and teardown. Fetching, parsing and
 * rendering the GLB live in gltf-track-loader.js, which is imported lazily
 * by the first model zone the browser loads.
 */
import { audio } from '../audio/audio-engine.ts';
import { resolveAssetModelPath } from './model-paths.js';
import { createBakedColliders } from './baked-collider.ts';

/** @typedef {import('../types/filament.ts').FilamentHandle} FilamentHandle */
/** @typedef {import('../types/map.ts').StampZone} StampZone */

/**
 * One loaded glTF asset (or LOD level): the gltfio asset and its renderable
 * entities (Filament entity handles).
 * @typedef {{ asset: FilamentHandle, entities: FilamentHandle[] }} TrackRenderGroup
 */

/**
 * @typedef {object} TrackModelEntry
 * @property {string} modelPath
 * @property {{ x: number, y: number, z: number }} offset
 * @property {import('./glb-mesh-parser.js').MeshBounds} bounds
 * @property {TrackRenderGroup[]} renderGroups
 * @property {number} activeLod
 * @property {{ distance: number, model: string }[]} lodLevels
 * @property {FilamentHandle} [asset]
 * @property {FilamentHandle[]} entities
 */

/**
 * The fields of a `model` stamp zone this loader reads. `material` (audio /
 * surface name) is an open stamp field, not part of the declared schema.
 * @typedef {Pick<StampZone, 'model' | 'scale' | 'rotY' | 'collider' | 'collisionMesh' | 'bakedCollider'
 *   | 'friction' | 'lod' | 'color' | 'materialPreset'>
 *   & { material?: string }} ModelZone
 */

/**
 * Game members the model-zone code (this module and gltf-track-loader.js) uses. `gltfAssetLoader`,
 * `loadedTrackModels` and `trackLodManager` are owned by this module (created
 * here / in `MarblesGame`) and declared by no shared host.
 * @typedef {Pick<import('../types/engine-context.ts').EngineContext, 'world' | 'engine' | 'scene' | 'material'>
 *   & { headless?: true }
 *   & Pick<import('../game/systems/physics-world.ts').PhysicsWorldHost, 'rendererType' | 'staticBodies'>
 *   & Pick<import('../game/systems/physics-world.ts').PhysicsWorld, 'createStaticBox' | 'createStaticMaterialInstance'>
 *   & Pick<import('../zones/methods/track-creation.ts').ZoneTrackCreation, 'createTrackZone'>
 *   & {
 *     gltfAssetLoader?: FilamentHandle,
 *     loadedTrackModels?: TrackModelEntry[],
 *     trackLodManager?: import('./track-lod-manager.js').TrackLodManager | null,
 *   }} ModelZoneHost
 */

/**
 * Create a `model` zone: Filament renderables + Rapier collider.
 *
 * A zone with a `bakedCollider` gets its colliders from the bake, before
 * anything is fetched. Building them synchronously keeps collider creation
 * order identical in every build. The headless world (completability
 * harness, ranked runs, server verifier) never fetches the GLB: a baked zone
 * gets the baked colliders, and an unbaked one gets the box fallback, the
 * same in the browser and in Node.
 *
 * An unbaked zone derives its collider from the GLB at load, as before. For
 * `trimesh` / `auto` / `hulls` that is now a welded trimesh with internal-edge
 * fixing (V-HACD only runs at author time); `convexHull` is unchanged.
 * Falls back to box track geometry when fetch or parse fails (unbaked only).
 *
 * @param {ModelZoneHost} game
 * @param {ModelZone} zone
 * @param {{ x: number, y: number, z: number }} offset
 * @returns {Promise<void>}
 */
export async function createModelZone(game, zone, offset) {
    const modelRef = zone.model;
    const modelPath = resolveAssetModelPath(modelRef);
    const rotY = zone.rotY ?? 0;
    const colliderType = zone.collider || 'trimesh';
    const friction = zone.friction ?? 0.5;
    const material = zone.material || 'metal';
    const baked = colliderType !== 'none' && zone.bakedCollider ? zone.bakedCollider : null;

    if (baked) {
        const body = createBakedColliders(game.world, baked, offset, { friction, rotY });
        if (body) {
            game.staticBodies.push(body);
            audio.registerBodyMaterial(body, material);
        }
    }

    if (!modelPath) {
        console.warn('[TRACK] Zone missing model path, using box fallback');
        if (!baked) game.createTrackZone(offset);
        return;
    }
    if (game.headless) {
        if (!baked) game.createTrackZone(offset);
        return;
    }

    const { loadModelZoneAsset } = await import('./gltf-track-loader.js');
    await loadModelZoneAsset(game, zone, offset, modelPath, !!baked);
}

/**
 * Release loaded track model GPU resources.
 * @param {Pick<ModelZoneHost, 'scene' | 'engine' | 'loadedTrackModels'>} game
 */
export function destroyLoadedTrackModels(game) {
    if (!game.loadedTrackModels?.length) return;

    const destroyed = new Set();
    for (const entry of game.loadedTrackModels) {
        for (const group of entry.renderGroups || []) {
            if (!group?.entities) continue;
            game.scene.removeEntities(group.entities);
            for (const entity of group.entities) {
                if (destroyed.has(entity)) continue;
                destroyed.add(entity);
                game.engine.destroyEntity(entity);
            }
            if (group.asset?.releaseSourceData) {
                try { group.asset.releaseSourceData(); } catch (_) { /* noop */ }
            }
        }
    }
    game.loadedTrackModels = [];
}
