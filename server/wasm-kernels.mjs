// @ts-check
/**
 * Load the MarblePhysics WASM build under Node, so the verifier can replay a
 * run with the same kernel backend the browser recorded it with (the
 * browser's wasm-bridge only loads it under `window` / `self`).
 *
 * Same binary as the browser (`public/wasm/marble_physics.{js,wasm}`), so the
 * f32 kernels give the same bits: WebAssembly float arithmetic is
 * deterministic, and the module is built without -ffast-math.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const WASM_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'wasm');

/** @type {Promise<import('../src/types/wasm-physics.js').MarblePhysicsWasmModule | null> | null} */
let loading = null;

/**
 * @returns {Promise<import('../src/types/wasm-physics.js').MarblePhysicsWasmModule | null>}
 *   the module instance, or null when the build artefacts are missing.
 */
export function loadMarblePhysicsWasmForNode() {
    loading ??= (async () => {
        const jsPath = path.join(WASM_DIR, 'marble_physics.js');
        const binPath = path.join(WASM_DIR, 'marble_physics.wasm');
        if (!existsSync(jsPath) || !existsSync(binPath)) return null;
        const mod = await import(pathToFileURL(jsPath).href);
        return mod.default({
            wasmBinary: new Uint8Array(readFileSync(binPath)),
            locateFile: (/** @type {string} */ file) => path.join(WASM_DIR, file),
        });
    })();
    return loading;
}
