#!/usr/bin/env node
/**
 * Model-zone colliders: the raw render-mesh trimesh (what the loader built
 * before baking) against the baked collider, on two meshes:
 *
 *   neon_showcase  the shipped map and its shipped bakedCollider (36 tris)
 *   dense          the same GLB tessellated into a dense triangle soup, as
 *                  exported hero art is (each triangle split 4^k times),
 *                  baked `auto` (weld + simplify) with mesh_tools
 *
 * For each: wall-catch events in a 60 s weaving autopilot run
 * (src/game/headless/wall-catch.js), and the median wall-clock step time
 * with 40 marbles held on the track along the same scripted paths for every
 * variant (repeats alternate the variants).
 *
 *   node --experimental-strip-types --no-warnings scripts/bench-model-colliders.mjs [--repeats 7] [--split 4]
 */
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { mapToRuntimeLevel } from '../src/levels/map-normalize.js';
import { buildHeadlessLevel, spawnReferenceMarble, advanceSimStep } from '../src/game/headless/headless-level.js';
import { measureWallCatches } from '../src/game/headless/wall-catch.js';
import { parseGlbMeshes, mergeMeshes } from '../src/assets/glb-mesh-parser.js';
import { bakeModelCollider } from '../src/mesh-tools/bake.ts';
import { loadMeshTools } from '../src/mesh-tools/mesh-tools.ts';

const args = process.argv.slice(2);
const num = (name, d) => { const i = args.indexOf(name); return i >= 0 ? Number(args[i + 1]) : d; };
const REPEATS = num('--repeats', 7);
const SPLIT = num('--split', 4);
const MARBLES = 40;
const STEPS = 900;

const root = new URL('../', import.meta.url);
const map = JSON.parse(fs.readFileSync(new URL('assets/maps/neon_showcase.json', root), 'utf8'));
const glb = new Uint8Array(fs.readFileSync(new URL('assets/tracks/neon_showcase.glb', root)));
const modelIndex = map.zones.findIndex((z) => z.type === 'model');

/** The map with the model zone's collider replaced by `bake`. */
function withBake(bake) {
    const m = structuredClone(map);
    m.zones[modelIndex].bakedCollider = bake;
    return m;
}

/** What the loader built before baking: the render mesh, unwelded, no flags. */
function rawBake(positions, indices) {
    return { ...map.zones[modelIndex].bakedCollider, trimesh: { vertices: [...positions], indices: [...indices], flags: 0 } };
}

/** Split every triangle into 4 (midpoints), `times` times: a dense soup, like exported art. */
function tessellate(positions, indices, times) {
    let p = Array.from(positions);
    let t = Array.from(indices);
    for (let k = 0; k < times; k++) {
        const np = [];
        const nt = [];
        const v = (i) => [p[i * 3], p[i * 3 + 1], p[i * 3 + 2]];
        const push = (x) => { np.push(...x); return np.length / 3 - 1; };
        const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
        for (let i = 0; i < t.length; i += 3) {
            const a = v(t[i]); const b = v(t[i + 1]); const c = v(t[i + 2]);
            const ab = mid(a, b); const bc = mid(b, c); const ca = mid(c, a);
            for (const tri of [[a, ab, ca], [ab, b, bc], [ca, bc, c], [ab, bc, ca]]) nt.push(...tri.map(push)); // soup: no sharing
        }
        p = np;
        t = nt;
    }
    return { positions: new Float32Array(p), indices: new Uint32Array(t) };
}

/** Write a one-mesh GLB (for baking the dense variant through the real bake path). */
function makeGlb(positions, indices) {
    const pos = new Uint8Array(positions.buffer.slice(0));
    const idx = new Uint8Array(indices.buffer.slice(0));
    const json = new TextEncoder().encode(JSON.stringify({
        asset: { version: '2.0' }, scenes: [{ nodes: [0] }], scene: 0, nodes: [{ name: 'dense', mesh: 0 }],
        meshes: [{ name: 'dense', primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 4 }] }],
        accessors: [
            { bufferView: 0, componentType: 5126, type: 'VEC3', count: positions.length / 3 },
            { bufferView: 1, componentType: 5125, type: 'SCALAR', count: indices.length },
        ],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: pos.length }, { buffer: 0, byteOffset: pos.length, byteLength: idx.length }],
        buffers: [{ byteLength: pos.length + idx.length }],
    }));
    const jl = json.length + ((4 - (json.length % 4)) % 4);
    const bl = pos.length + idx.length;
    const out = new Uint8Array(12 + 8 + jl + 8 + bl);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, out.length, true);
    dv.setUint32(12, jl, true); dv.setUint32(16, 0x4e4f534a, true); out.fill(0x20, 20, 20 + jl); out.set(json, 20);
    dv.setUint32(20 + jl, bl, true); dv.setUint32(24 + jl, 0x004e4942, true);
    out.set(pos, 28 + jl); out.set(idx, 28 + jl + pos.length);
    return out;
}

/**
 * Median ms per step with MARBLES marbles on the track. Their poses are
 * scripted (zig-zags down the ramp, resting on the surface found by a ray
 * cast outside the timed region), so every variant solves the same contact
 * configurations: free-rolling marbles would take different paths on
 * different colliders, and a marble that bounces off a bad seam costs less.
 */
async function stepTime(mapDef) {
    const level = mapToRuntimeLevel(mapDef, 'json');
    const game = await buildHeadlessLevel(level);
    const marbles = [];
    for (let i = 0; i < MARBLES; i++) marbles.push(spawnReferenceMarble(game, { x: 0, y: 20 + i, z: 2 }).rigidBody);
    advanceSimStep(game); // let the query pipeline see every collider
    let total = 0;
    for (let s = 0; s < STEPS; s++) {
        for (let i = 0; i < MARBLES; i++) {
            const phase = ((s * 0.7 + i * 23) % 120) / 120;
            const x = -2.4 + 4.8 * (phase < 0.5 ? phase * 2 : 2 - phase * 2);
            const z = 1 + ((s * 0.05 + i * 0.7) % 28);
            const hit = game.physicsQueries.castRay({ x, y: 12, z }, { x: 0, y: -1, z: 0 }, 20, { excludeDynamic: true });
            const y = hit ? hit.point.y + 0.495 : 8;
            marbles[i].setTranslation({ x, y, z }, true);
            marbles[i].setLinvel({ x: phase < 0.5 ? 4 : -4, y: 0, z: 3 }, true);
        }
        const t0 = performance.now();
        advanceSimStep(game);
        total += performance.now() - t0;
    }
    return total / STEPS;
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

async function compare(label, variants) {
    console.log(`\n${label}`);
    const times = Object.fromEntries(Object.keys(variants).map((k) => [k, []]));
    for (let r = 0; r < REPEATS; r++) {
        const order = r % 2 ? Object.keys(variants).reverse() : Object.keys(variants);
        for (const k of order) times[k].push(await stepTime(variants[k]));
    }
    for (const [k, mapDef] of Object.entries(variants)) {
        const level = mapToRuntimeLevel(mapDef, 'json');
        const catches = measureWallCatches(await buildHeadlessLevel(level), level, { seconds: 60 });
        const t = mapDef.zones[modelIndex].bakedCollider.trimesh;
        console.log(`  ${k.padEnd(6)} ${String(t.indices.length / 3).padStart(6)} tris  ${String(t.vertices.length / 3).padStart(6)} verts  `
            + `catch events ${String(catches.events).padStart(3)} (contact steps ${catches.contactSteps})  `
            + `step ${median(times[k]).toFixed(4)} ms (median of ${REPEATS}, ${MARBLES} marbles)`);
    }
}

const merged = mergeMeshes(parseGlbMeshes(glb.slice().buffer));
await compare('neon_showcase (shipped GLB)', {
    raw: withBake(rawBake(merged.positions, merged.indices)),
    baked: map,
});

const tools = await loadMeshTools();
if (!tools) {
    console.log('\ndense: skipped (mesh_tools not built: npm run build:wasm)');
} else {
    const dense = tessellate(merged.positions, merged.indices, SPLIT);
    const zone = { ...map.zones[modelIndex], collider: 'auto' };
    delete zone.bakedCollider;
    const res = await bakeModelCollider(makeGlb(dense.positions, dense.indices), zone, tools);
    await compare(`dense (shipped GLB tessellated ${4 ** SPLIT}x, triangle soup) → baked auto: ${res.notes.slice(1, 3).join('; ')}`, {
        raw: withBake(rawBake(dense.positions, dense.indices)),
        baked: withBake(res.bake),
    });
}
