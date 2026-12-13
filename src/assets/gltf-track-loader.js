// @ts-check
import RAPIER from '@dimforge/rapier3d-compat';
import { quatFromEuler } from '../math.ts';
import { audio } from '../audio/audio-engine.ts';
import { resolveAssetModelPath, modelBasePath } from './model-paths.js';
import {
    parseGlbMeshes,
    mergeMeshes,
    transformPositions,
    computeMeshBounds,
    selectCollisionMeshes,
    collisionOnlyNames,
} from './glb-mesh-parser.js';
import { MODEL_COLLISION_GROUPS, TRIMESH_FIX_INTERNAL_EDGES_TWO_SIDED } from './baked-collider.ts';
import { weldJs } from '../mesh-tools/weld.ts';

/** @typedef {import('../types/geometry.ts').Vec3} Vec3 */
/** @typedef {import('../types/filament.ts').FilamentHandle} FilamentHandle */

/** @typedef {import('./model-zone.js').ModelZone} ModelZone */
/** @typedef {import('./model-zone.js').ModelZoneHost} ModelZoneHost */
/** @typedef {import('./model-zone.js').TrackModelEntry} TrackModelEntry */
/** @typedef {import('./model-zone.js').TrackRenderGroup} TrackRenderGroup */

/**
 * Ensure a singleton Filament gltfio AssetLoader exists on the game instance.
 * @param {Pick<ModelZoneHost, 'engine' | 'gltfAssetLoader'>} game
 * @returns {FilamentHandle}
 */
export function ensureGltfAssetLoader(game) {
    if (game.gltfAssetLoader || !game.engine?.createAssetLoader) return game.gltfAssetLoader;
    game.gltfAssetLoader = game.engine.createAssetLoader();
    return game.gltfAssetLoader;
}

/**
 * The browser half of a model zone (model-zone.js `createModelZone` runs
 * first and has already built any baked colliders): fetch and parse the GLB,
 * derive the collider of an unbaked zone, and create the Filament
 * renderables and LODs. Loaded lazily, so the GLB parser stays out of the
 * entry chunk.
 *
 * @param {ModelZoneHost} game
 * @param {ModelZone} zone
 * @param {{ x: number, y: number, z: number }} offset
 * @param {string} modelPath resolved model URL
 * @param {boolean} baked whether model-zone.js built baked colliders
 * @returns {Promise<void>}
 */
export async function loadModelZoneAsset(game, zone, offset, modelPath, baked) {
    const modelRef = zone.model;
    const scale = zone.scale ?? 1;
    const rotY = zone.rotY ?? 0;
    const colliderType = zone.collider || 'trimesh';
    const friction = zone.friction ?? 0.5;
    const material = zone.material || 'metal';

    let buffer;
    try {
        const response = await fetch(modelPath);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        buffer = await response.arrayBuffer();
    } catch (error) {
        console.warn(`[TRACK] Failed to fetch ${modelPath}:`, error);
        if (!baked) game.createTrackZone(offset);
        return;
    }

    let meshes;
    try {
        meshes = parseGlbMeshes(buffer);
    } catch (error) {
        console.warn(`[TRACK] Failed to parse ${modelPath}:`, error);
        if (!baked) game.createTrackZone(offset);
        return;
    }

    const merged = mergeMeshes(meshes);
    const bounds = computeMeshBounds(transformPositions(merged.positions, scale, rotY));

    if (!baked && colliderType !== 'none') {
        const source = selectCollisionMeshes(meshes, zone.collisionMesh);
        const collision = mergeMeshes(source.meshes);
        createMeshCollider(game, transformPositions(collision.positions, scale, rotY), collision.indices, offset, colliderType, friction, material);
    }

    /** @type {TrackModelEntry} */
    const entry = {
        modelPath,
        offset,
        bounds,
        renderGroups: [],
        activeLod: 0,
        lodLevels: Array.isArray(zone.lod) ? zone.lod : [],
        entities: [],
    };
    const hiddenNodes = collisionOnlyNames(meshes, zone.collisionMesh);

    if (game.rendererType !== 'simple-webgl' && !window.usingSimpleRenderer) {
        try {
            const group = await loadFilamentRenderGroup(game, buffer, modelPath, offset, rotY, scale, zone, hiddenNodes);
            entry.renderGroups.push(group);
            entry.entities = group.entities;
            entry.asset = group.asset;
        } catch (error) {
            console.warn(`[TRACK] Filament render failed for ${modelPath}:`, error);
            spawnDebugBoxesFromBounds(game, offset, bounds, zone.color, !!baked);
        }
    } else {
        spawnDebugBoxesFromBounds(game, offset, bounds, zone.color, !!baked);
    }

    if (entry.lodLevels.length > 0) {
        for (const lodDef of entry.lodLevels) {
            const lodPath = resolveAssetModelPath(lodDef.model);
            if (!lodPath) continue;
            try {
                const lodResponse = await fetch(lodPath);
                if (!lodResponse.ok) continue;
                const lodBuffer = await lodResponse.arrayBuffer();
                const lodGroup = await loadFilamentRenderGroup(
                    game, lodBuffer, lodPath, offset, rotY, scale, zone, hiddenNodes
                );
                entry.renderGroups.push(lodGroup);
            } catch (error) {
                console.warn(`[TRACK] LOD load failed for ${lodDef.model}:`, error);
            }
        }

        if (entry.renderGroups.length > 1) {
            game.trackLodManager?.register(entry);
            for (const group of entry.renderGroups.slice(1)) {
                for (const entity of group.entities) {
                    game.scene.remove(entity);
                }
            }
        }
    }

    if (!game.loadedTrackModels) game.loadedTrackModels = [];
    game.loadedTrackModels.push(entry);

    console.log(`[TRACK] Loaded model ${modelRef} (${meshes.length} mesh(es), collider=${baked ? `baked ${zone.bakedCollider?.kind}` : colliderType})`);
}

/**
 * Unbaked collider, derived from the GLB at load. Vertices arrive already
 * scaled and yawed (transformPositions), so the body is unrotated.
 * `trimesh` / `auto` / `hulls` weld first and fix internal edges: the render
 * mesh is often a triangle soup, whose seams make marbles bump.
 * @param {ModelZoneHost} game
 * @param {Float32Array} positions
 * @param {Uint32Array} indices
 * @param {{ x: number, y: number, z: number }} offset
 * @param {string} colliderType
 * @param {number} friction
 * @param {string} material
 */
function createMeshCollider(game, positions, indices, offset, colliderType, friction, material) {
    const bodyDesc = RAPIER.RigidBodyDesc.fixed()
        .setTranslation(offset.x, offset.y, offset.z);
    const body = game.world.createRigidBody(bodyDesc);

    /** @returns {RAPIER.ColliderDesc} */
    const weldedTrimesh = () => {
        const welded = weldJs(positions, indices, 1e-4);
        if (colliderType === 'hulls') {
            console.warn('[TRACK] collider "hulls" has no bakedCollider; using a welded trimesh (bake it with level:lab --bake or the editor)');
        }
        return RAPIER.ColliderDesc.trimesh(welded.positions, welded.indices, TRIMESH_FIX_INTERNAL_EDGES_TWO_SIDED);
    };

    let colliderDesc = null;
    if (colliderType === 'convexHull') {
        colliderDesc = RAPIER.ColliderDesc.convexHull(positions);
        if (!colliderDesc) {
            console.warn('[TRACK] convexHull failed, falling back to trimesh');
            colliderDesc = weldedTrimesh();
        }
    } else {
        colliderDesc = weldedTrimesh();
    }

    colliderDesc.setFriction(friction);
    colliderDesc.setCollisionGroups(MODEL_COLLISION_GROUPS);
    game.world.createCollider(colliderDesc, body);
    game.staticBodies.push(body);
    audio.registerBodyMaterial(body, material);
}

/**
 * @param {ModelZoneHost} game
 * @param {ArrayBuffer} buffer
 * @param {string} modelPath
 * @param {{ x: number, y: number, z: number }} offset
 * @param {number} rotY
 * @param {number} scale
 * @param {ModelZone} zone
 * @param {string[]} [hiddenNodes] collision-only nodes (`collisionMesh`, `*_col`), not rendered
 * @returns {Promise<TrackRenderGroup>}
 */
async function loadFilamentRenderGroup(game, buffer, modelPath, offset, rotY, scale, zone, hiddenNodes = []) {
    const loader = ensureGltfAssetLoader(game);
    if (!loader) throw new Error('Filament AssetLoader unavailable');

    const asset = loader.createAsset(new Uint8Array(buffer));
    const basePath = modelBasePath(modelPath);

    await /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('GLTF resource load timeout')), 30000);
        asset.loadResources(
            () => { clearTimeout(timeout); resolve(); },
            null,
            basePath
        );
    }));

    /** @type {FilamentHandle[]} */
    let entities = asset.getRenderableEntities();
    if (hiddenNodes.length) {
        const hidden = new Set(hiddenNodes.flatMap((name) => /** @type {FilamentHandle[]} */ (asset.getEntitiesByName?.(name) ?? []))
            .map(entityKey));
        entities = entities.filter((/** @type {FilamentHandle} */ e) => !hidden.has(entityKey(e)));
    }
    if (!entities.length) throw new Error('No renderable entities in model');

    applyZoneTransform(game, entities, offset, rotY, scale);

    if (zone.materialPreset && game.material) {
        applyMaterialPresetOverride(game, entities, zone.materialPreset, zone.color);
    }

    game.scene.addEntities(entities);
    return { asset, entities };
}

/** Filament entities are Embind handles: compare them by id. @param {FilamentHandle} entity */
function entityKey(entity) {
    return typeof entity?.getId === 'function' ? entity.getId() : entity;
}

/**
 * Yaw by +rotY about Y, the same rotation transformPositions() applies to
 * an unbaked collider and quatFromYawPitchRoll({ yaw }) to a baked one.
 * (This used to yaw by -rotY, so a rotated model's collider and render
 * disagreed. No shipped map rotates a model zone.)
 * @param {Pick<ModelZoneHost, 'engine'>} game
 * @param {FilamentHandle[]} entities
 * @param {{ x: number, y: number, z: number }} offset
 * @param {number} rotY
 * @param {number} scale
 */
function applyZoneTransform(game, entities, offset, rotY, scale) {
    const tcm = game.engine.getTransformManager();
    const mat = new Float32Array(16);
    mat[0] = scale; mat[5] = scale; mat[10] = scale; mat[15] = 1;
    const cosY = Math.cos(rotY);
    const sinY = Math.sin(rotY);
    if (rotY) {
        mat[0] = cosY * scale;
        mat[2] = -sinY * scale;
        mat[8] = sinY * scale;
        mat[10] = cosY * scale;
    }
    mat[12] = offset.x;
    mat[13] = offset.y;
    mat[14] = offset.z;

    for (const entity of entities) {
        const inst = tcm.getInstance(entity);
        tcm.setTransform(inst, mat);
    }
}

/**
 * Optional: remap all primitives to the game's PBR material preset.
 * @param {Pick<ModelZoneHost, 'engine' | 'createStaticMaterialInstance'>} game
 * @param {FilamentHandle[]} entities
 * @param {string} materialPreset
 * @param {number[] | undefined} color
 */
function applyMaterialPresetOverride(game, entities, materialPreset, color) {
    const rm = game.engine.getRenderableManager();
    const matInstance = game.createStaticMaterialInstance(
        color || [0.6, 0.6, 0.6],
        materialPreset
    );

    for (const entity of entities) {
        const inst = rm.getInstance(entity);
        const count = rm.getPrimitiveCount(inst);
        for (let i = 0; i < count; i++) {
            rm.setMaterialInstanceAt(inst, i, matInstance);
        }
    }
}

/**
 * Simple-renderer / failed-render fallback: approximate mesh bounds with boxes.
 * A baked zone already has its colliders, and a bounds box would add a solid
 * block the verifier doesn't have, so it gets no box at all.
 * @param {Pick<ModelZoneHost, 'createStaticBox'>} game
 * @param {{ x: number, y: number, z: number }} offset
 * @param {TrackModelEntry['bounds']} bounds
 * @param {readonly number[] | undefined} color
 * @param {boolean} baked
 */
function spawnDebugBoxesFromBounds(game, offset, bounds, color, baked) {
    if (baked) return;
    const c = color || [0.5, 0.2, 0.8];
    const q = { x: 0, y: 0, z: 0, w: 1 };
    game.createStaticBox(
        {
            x: offset.x + bounds.center[0],
            y: offset.y + bounds.center[1],
            z: offset.z + bounds.center[2],
        },
        q,
        { x: bounds.halfExtent[0], y: bounds.halfExtent[1], z: bounds.halfExtent[2] },
        c,
        'metal'
    );
}
