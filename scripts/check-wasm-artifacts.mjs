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

import { spawnSync } from 'node:child_process';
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

/** @param {string[]} args @returns {{ ok: boolean, out: string }} */
function git(args) {
    const res = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    return { ok: !res.error && res.status === 0, out: (res.stdout ?? '').trim() };
}

/**
 * Checkout order sets mtimes, so a fresh clone can put the source a few ms
 * "after" the binaries. When both are tracked, compare history instead: stale
 * means uncommitted source edits, or a source commit that is not an ancestor of
 * the binaries' last commit. Returns undefined when git cannot answer.
 * @returns {boolean | undefined}
 */
function staleByGit() {
    const rels = ['wasm/marble_physics.cpp', 'public/wasm/marble_physics.wasm', 'public/wasm/marble_physics.js'];
    const tracked = git(['ls-files', '--error-unmatch', '--', ...rels]);
    if (!tracked.ok) return undefined;
    if (!git(['diff', '--quiet', 'HEAD', '--', rels[0] ?? '']).ok) return true;
    const cppCommit = git(['log', '-1', '--format=%H', '--', rels[0] ?? '']);
    if (!cppCommit.ok || !cppCommit.out) return undefined;
    for (const rel of rels.slice(1)) {
        const artefactCommit = git(['log', '-1', '--format=%H', '--', rel]);
        if (!artefactCommit.ok || !artefactCommit.out) return undefined;
        if (!git(['merge-base', '--is-ancestor', cppCommit.out, artefactCommit.out]).ok) return true;
    }
    return false;
}

const staleGit = staleByGit();
const stale = staleGit ?? cppTime > wasmTime + 1;

if (stale) {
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
