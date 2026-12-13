/**
 * Acceptance for baked model colliders:
 *
 *   1. neon_showcase (`collider: "auto"`, shipped bake): no wall-catch events
 *      in a 60 s weaving autopilot run (src/game/headless/wall-catch.js).
 *   2. Control: the same run on the raw render-mesh trimesh (what the loader
 *      built before baking) does catch, so the metric detects the symptom.
 *   3. Every manifest map's model zones: a `bakedCollider` that is current for
 *      the GLB on disk, and one whenever `collider` is hulls / auto.
 *
 * Step time is wall-clock and is measured by
 * scripts/bench-model-colliders.mjs rather than asserted here.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mapToRuntimeLevel } from '../src/levels/map-normalize.js';
import { buildHeadlessLevel } from '../src/game/headless/headless-level.js';
import { measureWallCatches } from '../src/game/headless/wall-catch.js';
import { parseGlbMeshes, mergeMeshes } from '../src/assets/glb-mesh-parser.js';
import { bakeStaleReason, colliderNeedsBake, fnv1a64 } from '../src/mesh-tools/bake.ts';
import { resolveAssetModelPath } from '../src/assets/model-paths.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const map = JSON.parse(fs.readFileSync(path.join(root, 'assets/maps/neon_showcase.json'), 'utf8'));
const zi = map.zones.findIndex((z) => z.type === 'model');
assert.equal(map.zones[zi].collider, 'auto');

// 1. Baked: no catches.
{
    const level = mapToRuntimeLevel(map, 'json');
    const r = measureWallCatches(await buildHeadlessLevel(level), level, { seconds: 60 });
    assert.equal(r.steps, 3600);
    assert.ok(r.contactSteps > 300, `the run rolls on the model collider (${r.contactSteps} contact steps)`);
    assert.equal(r.events, 0, `baked neon_showcase: ${r.events} wall-catch event(s), worst normal error ${r.worstDeg.toFixed(1)}°`);
}

// 2. Control: the raw render mesh catches.
{
    const glb = fs.readFileSync(path.join(root, 'assets/tracks/neon_showcase.glb'));
    const raw = mergeMeshes(parseGlbMeshes(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength)));
    const rawMap = structuredClone(map);
    rawMap.zones[zi].bakedCollider.trimesh = { vertices: [...raw.positions], indices: [...raw.indices], flags: 0 };
    const level = mapToRuntimeLevel(rawMap, 'json');
    const r = measureWallCatches(await buildHeadlessLevel(level), level, { seconds: 60 });
    assert.ok(r.events > 0, 'the raw render-mesh trimesh catches on internal edges (metric control)');
    const baked = map.zones[zi].bakedCollider.trimesh;
    assert.ok(baked.vertices.length < raw.positions.length, 'the bake welds the triangle soup');
}

// 3. Every manifest map: bakes present where needed, and current.
{
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'assets/manifest.json'), 'utf8'));
    const files = Object.values(manifest.maps ?? {}).map((m) => m.file).filter(Boolean);
    let checked = 0;
    for (const file of files) {
        const p = path.join(root, 'assets', file.replace(/^\.?\/?(assets\/)?/, ''));
        if (!fs.existsSync(p)) continue;
        const def = JSON.parse(fs.readFileSync(p, 'utf8'));
        (def.zones ?? []).forEach((zone, i) => {
            if (zone.type !== 'model' || !zone.model) return;
            if (!zone.bakedCollider && !colliderNeedsBake(zone)) return;
            const glbPath = path.join(root, resolveAssetModelPath(zone.model));
            const stale = bakeStaleReason(zone, fnv1a64(new Uint8Array(fs.readFileSync(glbPath))));
            assert.equal(stale, null, `${file} zone ${i}: bakedCollider is stale (${stale}); run npm run level:lab -- ${p} --bake --write`);
            checked++;
        });
    }
    assert.ok(checked >= 1, `checked the manifest's baked model zones (${checked})`);
}

console.log('model collider acceptance: ok');
