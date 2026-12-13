/**
 * Author-time collider baking (src/mesh-tools/bake.ts) and how the rest of
 * the game reads it: the GLB parser (node names / transforms, `*_col`
 * selection), staleness, the map-file splice used by `level:lab --bake
 * --write`, the editor pass (src/editor/collider-bake.ts), and the headless
 * world (baked zones never fetch, and the fingerprint covers the geometry).
 *
 * The V-HACD / simplify cases need public/wasm/mesh_tools.wasm and are skipped
 * without it (outside CI).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import RAPIER from '@dimforge/rapier3d-compat';
import {
    bakeModelCollider, bakeStaleReason, chooseTrimeshFlags, colliderNeedsBake, fnv1a64, float32Json, MeshToolsUnavailableError,
} from '../src/mesh-tools/bake.ts';
import { loadMeshTools } from '../src/mesh-tools/mesh-tools.ts';
import { weldJs } from '../src/mesh-tools/weld.ts';
import { spliceZoneField } from '../src/mesh-tools/map-splice.ts';
import { parseGlbMeshes, selectCollisionMeshes, collisionOnlyNames } from '../src/assets/glb-mesh-parser.js';
import { TRIMESH_FIX_INTERNAL_EDGES, TRIMESH_FIX_INTERNAL_EDGES_TWO_SIDED } from '../src/assets/baked-collider.ts';
import { bakeMapColliders, describeBakeReport } from '../src/editor/collider-bake.ts';
import { mapToRuntimeLevel } from '../src/levels/map-normalize.js';
import { buildHeadlessLevel } from '../src/game/headless/headless-level.js';
import { worldFingerprint } from '../src/game/ranked/run-world.ts';

const SHOWCASE_GLB = new Uint8Array(fs.readFileSync(new URL('../assets/tracks/neon_showcase.glb', import.meta.url)));
const SHOWCASE_MAP_TEXT = fs.readFileSync(new URL('../assets/maps/neon_showcase.json', import.meta.url), 'utf8');
const strict = process.env.CI === 'true' || process.env.WASM_ARTIFACTS_REQUIRED === '1';
const tools = await loadMeshTools();
if (!tools && strict) assert.fail('mesh_tools WASM missing (npm run build:wasm)');

// ── Hash and float formatting ────────────────────────────────────────────────
assert.equal(fnv1a64(new Uint8Array(0)), 'cbf29ce484222325', 'FNV-1a 64 offset basis');
assert.equal(fnv1a64(new TextEncoder().encode('a')), 'af63dc4c8601ec8c', 'FNV-1a 64("a")');
assert.equal(fnv1a64(new TextEncoder().encode('foobar')), '85944171f73967e8', 'FNV-1a 64("foobar")');
for (const x of [0, -0, 1, 0.1, 3.4000000953674316, -14.698114395141602, 1e-7, 123456.789, -3.4028234663852886e38]) {
    const n = float32Json(x);
    assert.equal(Math.fround(n), Math.fround(x) + 0, `float32Json(${x}) round-trips (-0 becomes 0, as in JSON)`);
    assert.ok(String(n).length <= String(Math.fround(x)).length, `float32Json(${x}) is not longer than the float64 form`);
}
assert.equal(float32Json(3.4000000953674316), 3.4);

// ── A tiny GLB writer: named nodes, optional translation ─────────────────────
function makeGlb(nodes) {
    const bins = [];
    const accessors = [];
    const bufferViews = [];
    const meshes = [];
    let offset = 0;
    const push = (arr, componentType, type, count) => {
        const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
        bins.push(bytes);
        bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.byteLength });
        accessors.push({ bufferView: bufferViews.length - 1, componentType, type, count });
        offset += bytes.byteLength;
        return accessors.length - 1;
    };
    const gltfNodes = nodes.map((n, i) => {
        const pos = push(new Float32Array(n.positions), 5126, 'VEC3', n.positions.length / 3);
        const idx = push(new Uint32Array(n.indices), 5125, 'SCALAR', n.indices.length);
        meshes.push({ name: `${n.name}_mesh`, primitives: [{ attributes: { POSITION: pos }, indices: idx, mode: 4 }] });
        return { name: n.name, mesh: i, ...(n.translation ? { translation: n.translation } : {}) };
    });
    const json = new TextEncoder().encode(JSON.stringify({
        asset: { version: '2.0' }, scenes: [{ nodes: gltfNodes.map((_, i) => i) }], scene: 0,
        nodes: gltfNodes, meshes, accessors, bufferViews, buffers: [{ byteLength: offset }],
    }));
    const jsonPad = (4 - (json.length % 4)) % 4;
    const binLen = offset + ((4 - (offset % 4)) % 4);
    const total = 12 + 8 + json.length + jsonPad + 8 + binLen;
    const out = new Uint8Array(total);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, total, true);
    dv.setUint32(12, json.length + jsonPad, true); dv.setUint32(16, 0x4e4f534a, true);
    out.set(json, 20); out.fill(0x20, 20 + json.length, 20 + json.length + jsonPad);
    let p = 20 + json.length + jsonPad;
    dv.setUint32(p, binLen, true); dv.setUint32(p + 4, 0x004e4942, true);
    p += 8;
    for (const b of bins) { out.set(b, p); p += b.byteLength; }
    return out;
}

/** A closed box as a triangle soup (every face has its own corners, like exported art). */
function soupBox(cx, cy, cz, hx, hy, hz) {
    const c = [[-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1], [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]]
        .map(([x, y, z]) => [cx + x * hx, cy + y * hy, cz + z * hz]);
    const quads = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 4, 7, 3], [1, 2, 6, 5], [3, 7, 6, 2], [0, 1, 5, 4]];
    const positions = [];
    const indices = [];
    for (const q of quads) {
        const b = positions.length / 3;
        for (const v of q) positions.push(...c[v]);
        indices.push(b, b + 1, b + 2, b, b + 2, b + 3);
    }
    return { positions, indices };
}

/** The JS weld of a soupBox. */
function weldBox(box) {
    return weldJs(new Float32Array(box.positions), new Uint32Array(box.indices), 1e-6);
}

// ── Parser: node names, node transforms, *_col selection ─────────────────────
const renderBox = soupBox(0, 0, 0, 4, 0.5, 10);
const colGlb = makeGlb([
    { name: 'Track', ...renderBox },
    { name: 'Track_col', ...soupBox(0, 0, 0, 4, 0.25, 10), translation: [0, 0.25, 0] },
]);
{
    const meshes = parseGlbMeshes(colGlb.buffer);
    assert.deepEqual(meshes.map((m) => m.nodeName), ['Track', 'Track_col']);
    const col = meshes[1];
    assert.equal(Math.min(...col.positions.filter((_, i) => i % 3 === 1)), 0, 'node translation is applied (y -0.25 + 0.25)');
    const sel = selectCollisionMeshes(meshes, undefined);
    assert.equal(sel.authored, true);
    assert.deepEqual(sel.names, ['Track_col'], '*_col nodes are the collision source');
    assert.deepEqual(collisionOnlyNames(meshes, undefined), ['Track_col'], '*_col nodes are hidden from rendering');
    assert.deepEqual(selectCollisionMeshes(meshes, 'Track').names, ['Track'], 'collisionMesh picks a node by name');
    const showcase = parseGlbMeshes(SHOWCASE_GLB.slice().buffer);
    assert.equal(selectCollisionMeshes(showcase, undefined).authored, false, 'no *_col node: the render mesh');
}

// ── Winding → trimesh flags ──────────────────────────────────────────────────
{
    /** Signed volume of a closed mesh. */
    const volume = (p, idx) => {
        let v = 0;
        for (let t = 0; t < idx.length; t += 3) {
            const [a, b, c] = [idx[t], idx[t + 1], idx[t + 2]].map((i) => [p[i * 3], p[i * 3 + 1], p[i * 3 + 2]]);
            v += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
        }
        return v;
    };
    const box = soupBox(0, 0, 0, 1, 1, 1);
    const welded = weldBox(box);
    // Scramble the winding of every other triangle (as exported art often is).
    const mixed = Uint32Array.from(welded.indices);
    for (let t = 0; t < mixed.length; t += 6) [mixed[t + 1], mixed[t + 2]] = [mixed[t + 2], mixed[t + 1]];
    const fixed = chooseTrimeshFlags(welded.positions, mixed);
    assert.equal(fixed.flags, TRIMESH_FIX_INTERNAL_EDGES, 'a closed box gets the one-sided fix');
    assert.ok(volume(welded.positions, fixed.indices) > 7.99, 'winding made consistent and outward (volume +8)');

    const inside = Uint32Array.from(welded.indices);
    for (let t = 0; t < inside.length; t += 3) [inside[t + 1], inside[t + 2]] = [inside[t + 2], inside[t + 1]];
    assert.ok(volume(welded.positions, chooseTrimeshFlags(welded.positions, inside).indices) > 7.99, 'inside-out box is flipped');

    const open = chooseTrimeshFlags(welded.positions, welded.indices.slice(0, 30)); // one face missing
    assert.equal(open.flags, TRIMESH_FIX_INTERNAL_EDGES_TWO_SIDED, 'an open mesh keeps back-face contacts');
    assert.deepEqual([...open.indices], [...welded.indices.slice(0, 30)], 'an open mesh keeps its winding');
}

// ── Bake without mesh tools (JS weld) ────────────────────────────────────────
{
    const zone = { model: 'tracks/neon_showcase.glb', collider: 'trimesh' };
    const res = await bakeModelCollider(SHOWCASE_GLB, zone, null);
    assert.equal(res.bake.kind, 'trimesh');
    assert.equal(res.bake.trimesh.vertices.length / 3, 24, 'the 108-vertex triangle soup welds to 24 vertices');
    assert.equal(res.bake.trimesh.indices.length / 3, 36);
    assert.equal(res.bake.trimesh.flags, TRIMESH_FIX_INTERNAL_EDGES, 'three closed boxes: one-sided edge fix');
    assert.equal(res.bake.source.tool, 'js-weld');
    assert.equal(res.bake.source.glbHash, fnv1a64(SHOWCASE_GLB));
    assert.equal(bakeStaleReason({ ...zone, bakedCollider: res.bake }, fnv1a64(SHOWCASE_GLB)), null, 'fresh bake is current');
    assert.match(bakeStaleReason({ ...zone, scale: 2, bakedCollider: res.bake }, fnv1a64(SHOWCASE_GLB)), /scale changed/);
    assert.match(bakeStaleReason({ ...zone, collider: 'hulls', bakedCollider: res.bake }, fnv1a64(SHOWCASE_GLB)), /collider changed/);
    assert.match(bakeStaleReason({ ...zone, bakedCollider: res.bake }, fnv1a64(colGlb)), /GLB changed/);
    assert.equal(bakeStaleReason({ ...zone, collider: 'none' }, 'x'), null, 'collider none needs no bake');
    assert.equal(colliderNeedsBake({ collider: 'auto' }), true);
    assert.equal(colliderNeedsBake({ collider: 'trimesh' }), false);

    const scaled = await bakeModelCollider(SHOWCASE_GLB, { ...zone, scale: 2 }, null);
    assert.equal(scaled.bake.trimesh.vertices[0], res.bake.trimesh.vertices[0] * 2, 'scale is baked into the vertices');

    const single = await bakeModelCollider(SHOWCASE_GLB, { ...zone, collider: 'convexHull' }, null);
    assert.equal(single.bake.kind, 'hulls');
    assert.equal(single.bake.hulls.length, 1);

    await assert.rejects(bakeModelCollider(SHOWCASE_GLB, { ...zone, collider: 'hulls' }, null), MeshToolsUnavailableError);
    await assert.rejects(bakeModelCollider(SHOWCASE_GLB, { ...zone, collider: 'auto', kinematic: { axis: 'vertical' } }, null), MeshToolsUnavailableError);
    const autoNoTools = await bakeModelCollider(SHOWCASE_GLB, { ...zone, collider: 'auto' }, null);
    assert.equal(autoNoTools.bake.kind, 'trimesh', 'static auto bakes welded-only without the tools');
    assert.ok(autoNoTools.notes.some((n) => /mesh tools unavailable/.test(n)));

    const authored = await bakeModelCollider(colGlb, { collider: 'auto' }, null);
    assert.deepEqual(authored.bake.source.nodes, ['Track_col']);
    assert.equal(authored.bake.trimesh.vertices.length / 3, 8, 'the *_col box, welded');
}

// ── Bake with mesh tools (V-HACD, simplify) ─────────────────────────────────
if (tools) {
    const hulls = await bakeModelCollider(SHOWCASE_GLB, { collider: 'hulls' }, tools, { hulls: { maxHulls: 8, resolution: 50000 } });
    assert.equal(hulls.bake.kind, 'hulls');
    assert.ok(hulls.bake.hulls.length >= 1 && hulls.bake.hulls.length <= 8);
    assert.equal(hulls.bake.source.params.maxHulls, 8);
    const again = await bakeModelCollider(SHOWCASE_GLB, { collider: 'hulls' }, tools, { hulls: { maxHulls: 8, resolution: 50000 } });
    assert.deepEqual(again.bake, hulls.bake, 'baking is deterministic');

    const kinematic = await bakeModelCollider(SHOWCASE_GLB, { collider: 'auto', kinematic: { axis: 'vertical' } }, tools);
    assert.equal(kinematic.bake.kind, 'hulls', 'a kinematic auto zone gets hulls');
    assert.equal(kinematic.bake.source.kinematic, true);

    // A dense, flat 40x40 grid (3200 triangles) simplifies to a handful.
    const n = 41;
    const positions = [];
    const indices = [];
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) positions.push(i * 0.5, 0, j * 0.5);
    for (let i = 0; i < n - 1; i++) for (let j = 0; j < n - 1; j++) {
        const a = i * n + j;
        indices.push(a, a + 1, a + n, a + 1, a + n + 1, a + n);
    }
    const grid = makeGlb([{ name: 'floor', positions, indices }]);
    const simplified = await bakeModelCollider(grid, { collider: 'auto' }, tools);
    // The border is locked (the track outline must not move), so its 160
    // edge vertices stay; the 1521 interior vertices collapse.
    const tris = simplified.bake.trimesh.indices.length / 3;
    assert.ok(tris <= 3200 / 10, `flat grid simplifies at least 10x (3200 → ${tris} triangles)`);
    const ys = simplified.bake.trimesh.vertices.filter((_, i) => i % 3 === 1);
    assert.ok(ys.every((y) => y === 0), 'simplification keeps the surface flat');
}

// ── Map splice: only the zone changes ────────────────────────────────────────
{
    const map = JSON.parse(SHOWCASE_MAP_TEXT);
    const zi = map.zones.findIndex((z) => z.type === 'model');
    const removed = spliceZoneField(SHOWCASE_MAP_TEXT, zi, 'bakedCollider', undefined);
    const removedMap = JSON.parse(removed);
    assert.equal(removedMap.zones[zi].bakedCollider, undefined);
    assert.deepEqual({ ...removedMap, zones: undefined }, { ...map, zones: undefined }, 'other fields untouched');
    const reinserted = spliceZoneField(removed, zi, 'bakedCollider', map.zones[zi].bakedCollider);
    assert.equal(reinserted, SHOWCASE_MAP_TEXT, 'remove + insert restores the file byte for byte');
    const replaced = spliceZoneField(SHOWCASE_MAP_TEXT, zi, 'bakedCollider', map.zones[zi].bakedCollider);
    assert.equal(replaced, SHOWCASE_MAP_TEXT, 'replacing with the same value is a no-op');
    const tricky = '{\n  "zones": [\n    { "type": "x", "s": "a } ] \\" {", "pos": [0, 0, 0] }\n  ]\n}\n';
    const out = spliceZoneField(tricky, 0, 'k', [1, 2]);
    assert.deepEqual(JSON.parse(out).zones[0], { type: 'x', s: 'a } ] " {', pos: [0, 0, 0], k: [1, 2] }, 'strings with brackets are skipped');
}

// ── Editor pass ──────────────────────────────────────────────────────────────
{
    const map = JSON.parse(SHOWCASE_MAP_TEXT);
    const zone = map.zones.find((z) => z.type === 'model');
    delete zone.bakedCollider;
    const fetchBytes = async (ref) => {
        assert.equal(ref, 'tracks/neon_showcase.glb');
        return SHOWCASE_GLB;
    };
    const first = await bakeMapColliders(map, fetchBytes);
    assert.equal(first.baked, 1);
    assert.ok(zone.bakedCollider);
    assert.ok(describeBakeReport(first));
    const second = await bakeMapColliders(map, fetchBytes);
    assert.deepEqual([second.baked, second.current], [0, 1], 'a current bake is not redone');
    const shipped = JSON.parse(SHOWCASE_MAP_TEXT).zones.find((z) => z.type === 'model').bakedCollider;
    if (tools) assert.deepEqual(zone.bakedCollider, shipped, 'the editor bakes what level:lab --bake shipped');
    const failing = await bakeMapColliders(map, async () => { throw new Error('offline'); });
    assert.equal(failing.failed.length, 1);
    assert.equal(describeBakeReport(failing).error, true);
}

// ── Headless world: the bake is the collider, the GLB is never fetched ──────
{
    await RAPIER.init();
    const realFetch = globalThis.fetch;
    globalThis.fetch = () => { throw new Error('headless builds must not fetch'); };
    try {
        const map = JSON.parse(SHOWCASE_MAP_TEXT);
        const game = await buildHeadlessLevel(mapToRuntimeLevel(map, 'json'));
        const meshes = [];
        game.world.forEachCollider((c) => { if (c.shape.type === RAPIER.ShapeType.TriMesh) meshes.push(c); });
        assert.equal(meshes.length, 1, 'one baked trimesh collider');
        assert.equal(meshes[0].shape.flags, TRIMESH_FIX_INTERNAL_EDGES);
        assert.equal(meshes[0].collisionGroups(), 0x00020001);

        const moved = JSON.parse(SHOWCASE_MAP_TEXT);
        moved.zones.find((z) => z.type === 'model').bakedCollider.trimesh.vertices[1] += 0.25;
        const other = await buildHeadlessLevel(mapToRuntimeLevel(moved, 'json'));
        assert.notDeepEqual(worldFingerprint(other.world), worldFingerprint(game.world), 'the fingerprint covers baked vertices');

        const unbaked = JSON.parse(SHOWCASE_MAP_TEXT);
        delete unbaked.zones.find((z) => z.type === 'model').bakedCollider;
        const fallback = await buildHeadlessLevel(mapToRuntimeLevel(unbaked, 'json'));
        let trimeshes = 0;
        fallback.world.forEachCollider((c) => { if (c.shape.type === RAPIER.ShapeType.TriMesh) trimeshes++; });
        assert.equal(trimeshes, 0, 'an unbaked zone headless is the box fallback (browser and server alike)');
    } finally {
        globalThis.fetch = realFetch;
    }
}

console.log(`collider bake: ok${tools ? '' : ' (mesh_tools not built: V-HACD / simplify cases skipped)'}`);
