/**
 * mesh_tools parity: the WASM `weld` (wasm/mesh_tools.cpp) and the pure-JS
 * fallback (src/mesh-tools/weld.ts) must return identical bytes: positions,
 * indices and remap, on random meshes and on edge cases (cell boundaries,
 * -0, NaN / Infinity, exact mode, degenerate triangles).
 *
 * The JS half always runs. The WASM half and the smoke checks of the other
 * tools are skipped when public/wasm/mesh_tools.wasm is absent, except in CI,
 * or with WASM_ARTIFACTS_REQUIRED=1, where a missing build fails the test.
 *
 *   node --experimental-strip-types tests/test_mesh_tools_parity.js
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { weldJs } from '../src/mesh-tools/weld.ts';
import { loadMeshTools, getWeld } from '../src/mesh-tools/mesh-tools.ts';
import { mulberry32 } from './support/physics-determinism.js';

// MESH_TOOLS_WASM_DIR=wasm/build-debug runs the same checks on the Debug/ASan build.
const wasmDir = process.env.MESH_TOOLS_WASM_DIR || fileURLToPath(new URL('../public/wasm/', import.meta.url));
const wasmPresent = existsSync(`${wasmDir.replace(/\/$/, '')}/mesh_tools.wasm`);
const strict = process.env.CI === 'true' || process.env.WASM_ARTIFACTS_REQUIRED === '1';

// ── JS weld behaviour (no WASM needed) ───────────────────────────────────────
{
    // Two triangles sharing an edge, with the shared vertices duplicated and jittered.
    const p = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1.00001, 0, 0, 1, 1, 0, 0, 1.00001, 0]);
    const i = new Uint32Array([0, 1, 2, 3, 4, 5]);
    const w = weldJs(p, i, 1e-3);
    assert.equal(w.positions.length / 3, 4, 'jittered duplicates merge');
    assert.deepEqual([...w.indices], [0, 1, 2, 1, 3, 2]);
    assert.deepEqual([...w.remap], [0, 1, 2, 1, 3, 2]);
    // Kept vertices keep their original values: welding moves nothing.
    assert.deepEqual([...w.positions.slice(3, 6)], [1, 0, 0]);

    const exact = weldJs(p, i, 0);
    assert.equal(exact.positions.length / 3, 6, 'epsilon 0 merges exact duplicates only');

    const degenerate = weldJs(new Float32Array([0, 0, 0, 1e-6, 0, 0, 1, 0, 0]), new Uint32Array([0, 1, 2]), 1e-3);
    assert.equal(degenerate.indices.length, 0, 'triangles collapsed by the weld are dropped');

    assert.throws(() => weldJs(new Float32Array(3), new Uint32Array([0, 0, 1]), 0), /index out of range/);
    assert.throws(() => weldJs(new Float32Array(4), new Uint32Array(0), 0), /multiple of 3/);
}

/** @returns {{ positions: Float32Array, indices: Uint32Array }} */
function randomMesh(seed, { verts = 400, tris = 600, spread = 10, clusterEps = 1e-3 } = {}) {
    const rnd = mulberry32(seed);
    const base = [];
    for (let v = 0; v < verts / 4; v++) base.push([(rnd() - 0.5) * spread, (rnd() - 0.5) * spread, (rnd() - 0.5) * spread]);
    const positions = new Float32Array(verts * 3);
    for (let v = 0; v < verts; v++) {
        const b = base[Math.floor(rnd() * base.length)];
        const j = () => (rnd() - 0.5) * clusterEps * 2;
        positions.set([b[0] + j(), b[1] + j(), b[2] + j()], v * 3);
    }
    const indices = new Uint32Array(tris * 3);
    for (let t = 0; t < indices.length; t++) indices[t] = Math.floor(rnd() * verts);
    return { positions, indices };
}

/** Meshes chosen to hit the corners of the algorithm. */
function edgeCaseMeshes() {
    const cases = [];
    // Vertices straddling cell boundaries at exactly k * epsilon.
    {
        const eps = 0.25;
        const pts = [];
        for (let k = -4; k <= 4; k++) pts.push(k * eps, 0, 0, k * eps - 1e-7, 0, 0, k * eps + eps, 0, 0);
        cases.push({ name: 'cell boundaries', eps, positions: new Float32Array(pts), indices: new Uint32Array([0, 1, 2, 3, 4, 5, 6, 7, 8]) });
    }
    // -0 vs +0, NaN and Infinity components.
    cases.push({
        name: '-0, NaN, Infinity',
        eps: 1e-3,
        positions: new Float32Array([-0, 0, -0, 0, 0, 0, NaN, 1, 1, NaN, 1, 1, Infinity, 0, 0, Infinity, 0, 0, 1, 1, 1]),
        indices: new Uint32Array([0, 1, 6, 2, 3, 6, 4, 5, 6, 0, 2, 4]),
    });
    // Exact mode on a mesh with true duplicates.
    {
        const m = randomMesh(7, { clusterEps: 0 });
        cases.push({ name: 'exact duplicates (epsilon 0)', eps: 0, ...m });
        cases.push({ name: 'negative epsilon = exact', eps: -1, ...m });
    }
    // A chain of points each within epsilon of the next: merge is not transitive.
    {
        const pts = [];
        for (let k = 0; k < 30; k++) pts.push(k * 0.009, 0, 0);
        cases.push({ name: 'chain (non-transitive)', eps: 0.01, positions: new Float32Array(pts), indices: new Uint32Array([0, 1, 2, 3, 15, 29]) });
    }
    // Large coordinates with a tiny epsilon.
    cases.push({ name: 'large coordinates', eps: 1e-5, ...randomMesh(11, { spread: 1e5, clusterEps: 1e-5 }) });
    return cases;
}

function sameBytes(a, b, what) {
    assert.equal(a.constructor.name, b.constructor.name, `${what}: array type`);
    assert.equal(a.length, b.length, `${what}: length`);
    assert.deepEqual(
        new Uint8Array(a.buffer, a.byteOffset, a.byteLength),
        new Uint8Array(b.buffer, b.byteOffset, b.byteLength),
        `${what}: bytes`,
    );
}

const tools = wasmPresent ? await loadMeshTools({ wasmDir }) : null;
if (!tools) {
    if (strict) assert.fail('public/wasm/mesh_tools.{js,wasm} missing or failed to load (run npm run build:wasm)');
    const { backend } = await getWeld();
    assert.equal(backend, 'js', 'getWeld falls back to the JS weld when the WASM is absent');
    console.log('mesh_tools parity: WASM not built, JS weld checks only (skipped parity)');
    process.exit(0);
}

// ── weld: WASM == JS, byte for byte ─────────────────────────────────────────
let compared = 0;
for (const c of edgeCaseMeshes()) {
    const a = tools.weld(c.positions, c.indices, c.eps);
    const b = weldJs(c.positions, c.indices, c.eps);
    sameBytes(a.positions, b.positions, `${c.name} positions`);
    sameBytes(a.indices, b.indices, `${c.name} indices`);
    sameBytes(a.remap, b.remap, `${c.name} remap`);
    compared++;
}
for (let seed = 1; seed <= 40; seed++) {
    const m = randomMesh(seed * 7919);
    for (const eps of [1e-4, 1e-3, 5e-3, 0.05]) {
        const a = tools.weld(m.positions, m.indices, eps);
        const b = weldJs(m.positions, m.indices, eps);
        sameBytes(a.positions, b.positions, `seed ${seed} eps ${eps} positions`);
        sameBytes(a.indices, b.indices, `seed ${seed} eps ${eps} indices`);
        sameBytes(a.remap, b.remap, `seed ${seed} eps ${eps} remap`);
        compared++;
    }
}
assert.throws(() => tools.weld(new Float32Array(3), new Uint32Array([0, 0, 1]), 0), /index out of range/);
assert.equal((await getWeld()).backend, 'wasm');

// ── The other tools: shape-level smoke checks ───────────────────────────────
{
    // A closed unit cube, faces with their own (duplicated) corners.
    const corners = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]];
    const quads = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 4, 7, 3], [1, 2, 6, 5], [3, 7, 6, 2], [0, 1, 5, 4]];
    const pos = [];
    const idx = [];
    for (const q of quads) {
        const b = pos.length / 3;
        for (const v of q) pos.push(...corners[v]);
        idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
    }
    const cube = tools.weld(new Float32Array(pos), new Uint32Array(idx), 1e-6);
    assert.equal(cube.positions.length / 3, 8);

    const s = tools.simplify(cube.positions, cube.indices, 0.01);
    assert.ok(s.indices.length > 0 && s.indices.length <= cube.indices.length, 'simplify keeps a non-empty mesh');
    assert.ok(Math.max(...s.indices) < s.positions.length / 3, 'simplify output indices are compacted');

    const hulls = tools.convexDecompose(cube.positions, cube.indices, { maxHulls: 4, resolution: 20000, maxVertsPerHull: 16 });
    assert.ok(hulls.length >= 1, 'a cube decomposes into at least one hull');
    for (const h of hulls) assert.ok(h.positions.length / 3 <= 16, 'maxVertsPerHull is honoured');
    const again = tools.convexDecompose(cube.positions, cube.indices, { maxHulls: 4, resolution: 20000, maxVertsPerHull: 16 });
    assert.deepEqual(again.map((h) => [...h.positions]), hulls.map((h) => [...h.positions]), 'decomposition is deterministic');

    const r = tools.optimizeForRender(cube.positions, cube.indices);
    assert.equal(r.indices.length, cube.indices.length, 'optimizeForRender keeps every triangle');
    assert.equal(r.remap.length, cube.positions.length / 3);
}

console.log(`mesh_tools parity: weld WASM == JS on ${compared} meshes (${tools.version})`);
