#!/usr/bin/env node
/**
 * Fail when MarblePhysics C++ source is newer than committed public/wasm artefacts.
 *
 * Usage:
 *   node scripts/check-wasm-artifacts.mjs
 *   npm run check:wasm
 *
 * CI runs this immediately after `npm run build:wasm` so a skipped/failed WASM
 * build cannot leave stale binaries in the tree.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cppPath = path.join(root, 'wasm', 'marble_physics.cpp');
const wasmPath = path.join(root, 'public', 'wasm', 'marble_physics.wasm');
const jsPath = path.join(root, 'public', 'wasm', 'marble_physics.js');

function mtimeMs(filePath) {
    return statSync(filePath).mtimeMs;
}

if (!existsSync(cppPath)) {
    console.error(`[check:wasm] missing source: ${cppPath}`);
    process.exit(1);
}

if (!existsSync(wasmPath) || !existsSync(jsPath)) {
    const strict = process.env.CI === 'true' || process.env.WASM_ARTIFACTS_REQUIRED === '1';
    const msg = '[check:wasm] public/wasm/marble_physics.{js,wasm} not found — run npm run build:wasm';
    if (strict) {
        console.error(msg);
        process.exit(1);
    }
    console.warn(`${msg} (non-CI: skipping stale check)`);
    process.exit(0);
}

const cppTime = mtimeMs(cppPath);
const wasmTime = Math.max(mtimeMs(wasmPath), mtimeMs(jsPath));

if (cppTime > wasmTime + 1) {
    console.error('[check:wasm] Stale WASM artefacts detected.');
    console.error(`  source : ${cppPath} (${new Date(cppTime).toISOString()})`);
    console.error(`  wasm   : ${wasmPath} (${new Date(wasmTime).toISOString()})`);
    console.error('  Run: npm run build:wasm');
    process.exit(1);
}

// mesh_tools (author-time only: editor + level:lab). Optional outside CI like
// marble_physics; stale when its own source or the vendored pins are newer.
{
    const meshSources = ['wasm/mesh_tools.cpp', 'wasm/vhacd_impl.cpp', 'wasm/third_party/PINS.md']
        .map((p) => path.join(root, p));
    const meshOut = ['public/wasm/mesh_tools.js', 'public/wasm/mesh_tools.wasm'].map((p) => path.join(root, p));
    if (!meshOut.every((p) => existsSync(p))) {
        const strict = process.env.CI === 'true' || process.env.WASM_ARTIFACTS_REQUIRED === '1';
        const msg = '[check:wasm] public/wasm/mesh_tools.{js,wasm} not found — run npm run build:wasm';
        if (strict) {
            console.error(msg);
            process.exit(1);
        }
        console.warn(`${msg} (non-CI: skipping stale check)`);
    } else {
        const srcTime = Math.max(...meshSources.filter((p) => existsSync(p)).map(mtimeMs));
        const outTime = Math.min(...meshOut.map(mtimeMs));
        if (srcTime > outTime + 1) {
            console.error('[check:wasm] Stale mesh_tools artefacts detected. Run: npm run build:wasm');
            process.exit(1);
        }
    }
}

// WasmBatchRunner reads Module.HEAPF32. It is not in EXPORTED_RUNTIME_METHODS
// (Emscripten 3.1.50 rejects it there) because the glue assigns it itself;
// fail loudly if a toolchain bump stops doing that.
if (!/\.HEAPF32\s*=/.test(readFileSync(jsPath, 'utf8'))) {
    console.error('[check:wasm] marble_physics.js no longer assigns Module.HEAPF32 — wasm-bridge.js batch path would break.');
    process.exit(1);
}

console.log('[check:wasm] MarblePhysics and mesh_tools artefacts are up to date.');
