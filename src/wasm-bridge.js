// @ts-check
/**
 * wasm-bridge.js
 *
 * JavaScript façade for the MarblePhysics C++ WebAssembly module.
 *
 * Usage
 * ─────
 *   import { initMarblePhysicsWasm, getMarblePhysics, FORCE_BATCH_THRESHOLD } from './wasm-bridge.js';
 *
 *   // Call once during game initialisation:
 *   await initMarblePhysicsWasm();
 *
 *   // Call anywhere in the game loop:
 *   const physics = getMarblePhysics();
 *   const force = physics.computeForceField(...);
 *   physics.computeForceFieldsBatch(positions, strengths, out, count, ...);
 *
 * If the WASM binary cannot be loaded (e.g. Emscripten build hasn't run yet,
 * or a Content-Security-Policy blocks it) the module transparently falls back
 * to equivalent pure-JavaScript implementations so the game keeps running.
 *
 * Adding new functions
 * ────────────────────
 *   1. Implement in wasm/marble_physics.cpp + register in EMSCRIPTEN_BINDINGS.
 *   2. Add a matching entry under `jsFallback` below.
 *   3. Re-run `npm run build:wasm`.
 */

/** @typedef {import('./types/wasm-physics.js').MarblePhysicsApi} MarblePhysicsApi */
/** @typedef {import('./types/wasm-physics.js').MarblePhysicsWasmModule} MarblePhysicsWasmModule */
/** @typedef {import('./types/geometry.js').Vec3} Vec3 */

/** Use batched force-field evaluation when entity count exceeds this threshold. */
export const FORCE_BATCH_THRESHOLD = 8;

/**
 * Minimum entity count before WASM HEAPF32 batch copy pays off over JS batch.
 * See docs/PERFORMANCE_BASELINE.md (crossover ~200 entities in Node micro-bench).
 */
export const WASM_HEAP_BATCH_MIN = 200;

const BASE_URL = (typeof import.meta !== 'undefined' && import.meta.env?.BASE_URL) || '/';
const NORMALIZED_BASE = BASE_URL.endsWith('/') ? BASE_URL : `${BASE_URL}/`;
const WASM_MODULE_URL = `${NORMALIZED_BASE}wasm/marble_physics.js`;
const WASM_BINARY_URL = `${NORMALIZED_BASE}wasm/marble_physics.wasm`;


/**
 * Scalar WASM calls always write three floats into their fixed-size output view.
 * @param {Float32Array} view
 * @returns {Vec3}
 */
function vec3FromView(view) {
    return {
        x: /** @type {number} */ (view[0]),
        y: /** @type {number} */ (view[1]),
        z: /** @type {number} */ (view[2]),
    };
}

// ── Pure-JS fallbacks ─────────────────────────────────────────────────────────

/**
 * @param {number} fieldX
 * @param {number} fieldY
 * @param {number} fieldZ
 * @param {number} marbleX
 * @param {number} marbleY
 * @param {number} marbleZ
 * @param {number} strength
 * @param {number} falloffExp
 * @param {number} minDist
 * @param {number} maxDist
 * @param {number} [softening]
 * @returns {Vec3}
 */
function computeForceFieldScalar(
    fieldX, fieldY, fieldZ,
    marbleX, marbleY, marbleZ,
    strength, falloffExp, minDist, maxDist,
    softening = 0,
) {
    const dx = fieldX - marbleX;
    const dy = fieldY - marbleY;
    const dz = fieldZ - marbleZ;
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);

    if (dist > maxDist || dist < 1e-6) return { x: 0, y: 0, z: 0 };

    const clampedDist = Math.max(dist, minDist);
    const falloff = Math.pow(clampedDist, falloffExp) + softening;
    const forceMag = strength / falloff;

    return {
        x: (dx / dist) * forceMag,
        y: (dy / dist) * forceMag,
        z: (dz / dist) * forceMag
    };
}

/** @type {MarblePhysicsApi} */
const jsFallback = {
    /**
     * Doppler playback-rate multiplier for a moving audio source (marble)
     * heard by a stationary listener (camera). Projects the source velocity
     * onto the listener->source axis and scales by a reference speed,
     * clamped to +/-maxShift so the pitch shift stays musical.
     *
     * @param {number} vx/vy/vz Source (marble) velocity.
     * @param {number} camX/camY/camZ Listener (camera) position.
     * @param {number} marbleX/marbleY/marbleZ Source (marble) position.
     * @param {number} speedOfSound Reference speed used to scale the shift.
     * @param {number} maxShift Clamp fraction, e.g. 0.3 for +/-30%.
     * @returns {number} Playback-rate multiplier, 1.0 = no shift.
     */
    computeDopplerRate(vx, vy, vz, camX, camY, camZ, marbleX, marbleY, marbleZ, speedOfSound, maxShift) {
        const dx = camX - marbleX, dy = camY - marbleY, dz = camZ - marbleZ;
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (dist < 1e-5 || speedOfSound < 1e-5) return 1;
        const radial = (vx * dx + vy * dy + vz * dz) / dist;
        const rate = 1 + radial / speedOfSound;
        return Math.min(Math.max(rate, 1 - maxShift), 1 + maxShift);
    },

    /**
     * Inverse-power-law force field impulse (attraction or repulsion).
     *
     * @param {number} fieldX/Y/Z  Origin of the force field.
     * @param {number} marbleX/Y/Z Position of the marble.
     * @param {number} strength    Positive = attract, negative = repel.
     * @param {number} falloffExp  Distance exponent (2 = inverse-square law).
     * @param {number} minDist     Minimum clamped distance to avoid singularity.
     * @param {number} maxDist     Effective radius; force = 0 beyond this.
     * @param {number} softening   Added to falloff denominator (magnet uses 1).
     * @returns {Vec3}
     */
    computeForceField(fieldX, fieldY, fieldZ,
                      marbleX, marbleY, marbleZ,
                      strength, falloffExp, minDist, maxDist, softening = 0) {
        return computeForceFieldScalar(
            fieldX, fieldY, fieldZ,
            marbleX, marbleY, marbleZ,
            strength, falloffExp, minDist, maxDist, softening
        );
    },

    /**
     * Writes force xyz into `out` (length ≥ 3) without allocating a result object.
     *
     * @param {Float32Array | number[]} out
     */
    computeForceFieldInto(out,
                          fieldX, fieldY, fieldZ,
                          marbleX, marbleY, marbleZ,
                          strength, falloffExp, minDist, maxDist, softening = 0) {
        const force = computeForceFieldScalar(
            fieldX, fieldY, fieldZ,
            marbleX, marbleY, marbleZ,
            strength, falloffExp, minDist, maxDist, softening
        );
        out[0] = force.x;
        out[1] = force.y;
        out[2] = force.z;
    },

    /**
     * Batched force-field evaluation.
     *
     * @param {Float32Array} positions length count * 3
     * @param {Float32Array} strengths length count
     * @param {Float32Array} out       length count * 3
     * @param {number} count
     */
    computeForceFieldsBatch(positions, strengths, out, count,
                            fieldX, fieldY, fieldZ,
                            falloffExp, minDist, maxDist, softening = 0) {
        for (let i = 0; i < count; i++) {
            const base = i * 3;
            const strengthAt = strengths[i] ?? 0;
            const force = computeForceFieldScalar(
                fieldX, fieldY, fieldZ,
                positions[base] ?? 0, positions[base + 1] ?? 0, positions[base + 2] ?? 0,
                strengthAt, falloffExp, minDist, maxDist, softening
            );
            out[base] = force.x;
            out[base + 1] = force.y;
            out[base + 2] = force.z;
        }
    },

    /**
     * Hooke's-law spring force with velocity damping along the spring axis.
     *
     * @param {number} marbleX/Y/Z  Marble world position.
     * @param {number} anchorX/Y/Z  Anchor (fixed) world position.
     * @param {number} restLength   Natural length of the spring.
     * @param {number} stiffness    Spring constant k (N/m).
     * @param {number} damping      Damping coefficient c (N·s/m).
     * @param {number} velX/Y/Z     Marble velocity.
     * @returns {Vec3}
     */
    computeSpringForce(marbleX, marbleY, marbleZ,
                       anchorX, anchorY, anchorZ,
                       restLength, stiffness, damping,
                       velX, velY, velZ) {
        const dx = anchorX - marbleX;
        const dy = anchorY - marbleY;
        const dz = anchorZ - marbleZ;
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);

        if (dist < 1e-6) return { x: 0, y: 0, z: 0 };

        const nx = dx / dist;
        const ny = dy / dist;
        const nz = dz / dist;
        const extension = dist - restLength;
        const velAlongAxis = velX * nx + velY * ny + velZ * nz;
        const fMag = stiffness * extension - damping * velAlongAxis;

        return { x: nx * fMag, y: ny * fMag, z: nz * fMag };
    },

    /**
     * Writes spring force xyz into `out` (length ≥ 3) without allocating.
     *
     * @param {Float32Array | number[]} out
     */
    computeSpringForceInto(out,
                           marbleX, marbleY, marbleZ,
                           anchorX, anchorY, anchorZ,
                           restLength, stiffness, damping,
                           velX, velY, velZ) {
        const dx = anchorX - marbleX;
        const dy = anchorY - marbleY;
        const dz = anchorZ - marbleZ;
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);

        if (dist < 1e-6) {
            out[0] = 0;
            out[1] = 0;
            out[2] = 0;
            return;
        }

        const nx = dx / dist;
        const ny = dy / dist;
        const nz = dz / dist;
        const extension = dist - restLength;
        const velAlongAxis = velX * nx + velY * ny + velZ * nz;
        const fMag = stiffness * extension - damping * velAlongAxis;

        out[0] = nx * fMag;
        out[1] = ny * fMag;
        out[2] = nz * fMag;
    },

    /**
     * Closest point on segment p0→p1 to query point q.
     * Useful for grapple-hook and rail-slide mechanics.
     *
     * @returns {Vec3}
     */
    closestPointOnSegment(p0x, p0y, p0z, p1x, p1y, p1z, qx, qy, qz) {
        const dx = p1x - p0x, dy = p1y - p0y, dz = p1z - p0z;
        const lenSq = dx * dx + dy * dy + dz * dz;
        if (lenSq < 1e-12) return { x: p0x, y: p0y, z: p0z };

        const t = Math.min(1, Math.max(0,
            ((qx - p0x) * dx + (qy - p0y) * dy + (qz - p0z) * dz) / lenSq));
        return { x: p0x + t * dx, y: p0y + t * dy, z: p0z + t * dz };
    }
};

// ── WASM batch runner (HEAPF32 views) ─────────────────────────────────────────

class WasmBatchRunner {
    /**
     * @param {MarblePhysicsWasmModule} wasmModule
     */
    constructor(wasmModule) {
        this._mod = wasmModule;
        this._malloc = wasmModule._malloc;
        this._free = wasmModule._free;
        this._heapCache = wasmModule.HEAPF32;
        this._positionsPtr = 0;
        this._strengthsPtr = 0;
        this._forcesPtr = 0;
        this._capacity = 0;
        this._scalarOutPtr = this._malloc(12);
        this._scalarOutViewCache = new Float32Array(
            wasmModule.HEAPF32.buffer, this._scalarOutPtr, 3
        );
    }

    /**
     * Current HEAPF32 view. With ALLOW_MEMORY_GROWTH, a `_malloc` that grows
     * memory swaps `Module.HEAPF32` for a view over the new buffer and detaches
     * the old one, so cached views are re-derived whenever the buffer changes.
     */
    get _heap() {
        this._refreshViews();
        return this._heapCache;
    }

    /** 3-float scratch output in WASM memory; valid until the next scalar call. */
    get _scalarOutView() {
        this._refreshViews();
        return this._scalarOutViewCache;
    }

    _refreshViews() {
        const heap = this._mod.HEAPF32;
        if (heap.buffer === this._heapCache.buffer) return;
        this._heapCache = heap;
        this._scalarOutViewCache = new Float32Array(heap.buffer, this._scalarOutPtr, 3);
    }

    /**
     * @param {number} count
     */
    _ensureCapacity(count) {
        if (count <= this._capacity) return;

        this._freeBuffers();
        const posBytes = count * 3 * 4;
        const strBytes = count * 4;
        const forceBytes = count * 3 * 4;

        this._positionsPtr = this._malloc(posBytes);
        this._strengthsPtr = this._malloc(strBytes);
        this._forcesPtr = this._malloc(forceBytes);
        this._capacity = count;
    }

    _freeBuffers() {
        if (!this._mod) return;
        if (this._positionsPtr) this._free(this._positionsPtr);
        if (this._strengthsPtr) this._free(this._strengthsPtr);
        if (this._forcesPtr) this._free(this._forcesPtr);
        this._positionsPtr = 0;
        this._strengthsPtr = 0;
        this._forcesPtr = 0;
        this._capacity = 0;
    }

    /**
     * @param {number} fieldX
     * @param {number} fieldY
     * @param {number} fieldZ
     * @param {number} marbleX
     * @param {number} marbleY
     * @param {number} marbleZ
     * @param {number} strength
     * @param {number} falloffExp
     * @param {number} minDist
     * @param {number} maxDist
     * @param {number} [softening]
     * @returns {Float32Array} reusable 3-float view (valid until next scalar Out call)
     */
    computeForceFieldOut(fieldX, fieldY, fieldZ,
                         marbleX, marbleY, marbleZ,
                         strength, falloffExp, minDist, maxDist, softening = 0) {
        this._mod.computeForceFieldOut(
            this._scalarOutPtr,
            fieldX, fieldY, fieldZ,
            marbleX, marbleY, marbleZ,
            strength, falloffExp, minDist, maxDist, softening
        );
        return this._scalarOutView;
    }

    /**
     * @param {Float32Array | number[]} out length ≥ 3
     * @param {number} fieldX
     * @param {number} fieldY
     * @param {number} fieldZ
     * @param {number} marbleX
     * @param {number} marbleY
     * @param {number} marbleZ
     * @param {number} strength
     * @param {number} falloffExp
     * @param {number} minDist
     * @param {number} maxDist
     * @param {number} [softening]
     */
    computeForceFieldInto(out, fieldX, fieldY, fieldZ,
                          marbleX, marbleY, marbleZ,
                          strength, falloffExp, minDist, maxDist, softening = 0) {
        const view = this.computeForceFieldOut(
            fieldX, fieldY, fieldZ,
            marbleX, marbleY, marbleZ,
            strength, falloffExp, minDist, maxDist, softening
        );
        out[0] = /** @type {number} */ (view[0]);
        out[1] = /** @type {number} */ (view[1]);
        out[2] = /** @type {number} */ (view[2]);
    }

    /**
     * @param {Float32Array | number[]} out
     * @param {number} marbleX
     * @param {number} marbleY
     * @param {number} marbleZ
     * @param {number} anchorX
     * @param {number} anchorY
     * @param {number} anchorZ
     * @param {number} restLength
     * @param {number} stiffness
     * @param {number} damping
     * @param {number} velX
     * @param {number} velY
     * @param {number} velZ
     */
    computeSpringForceInto(out,
                           marbleX, marbleY, marbleZ,
                           anchorX, anchorY, anchorZ,
                           restLength, stiffness, damping,
                           velX, velY, velZ) {
        this._mod.computeSpringForceOut(
            this._scalarOutPtr,
            marbleX, marbleY, marbleZ,
            anchorX, anchorY, anchorZ,
            restLength, stiffness, damping,
            velX, velY, velZ
        );
        out[0] = /** @type {number} */ (this._scalarOutView[0]);
        out[1] = /** @type {number} */ (this._scalarOutView[1]);
        out[2] = /** @type {number} */ (this._scalarOutView[2]);
    }

    /**
     * @param {Float32Array} positions
     * @param {Float32Array} strengths
     * @param {Float32Array} out
     * @param {number} count
     * @param {number} fieldX
     * @param {number} fieldY
     * @param {number} fieldZ
     * @param {number} falloffExp
     * @param {number} minDist
     * @param {number} maxDist
     * @param {number} [softening]
     */
    computeForceFieldsBatch(positions, strengths, out, count,
                            fieldX, fieldY, fieldZ,
                            falloffExp, minDist, maxDist, softening = 0) {
        this._ensureCapacity(count);

        const heap = this._heap;
        const posOffset = this._positionsPtr >> 2;
        const strOffset = this._strengthsPtr >> 2;
        const outOffset = this._forcesPtr >> 2;

        heap.set(positions.subarray(0, count * 3), posOffset);
        heap.set(strengths.subarray(0, count), strOffset);

        this._mod.computeForceFieldsBatch(
            this._positionsPtr, this._strengthsPtr, this._forcesPtr, count,
            fieldX, fieldY, fieldZ, falloffExp, minDist, maxDist, softening
        );

        out.set(heap.subarray(outOffset, outOffset + count * 3));
    }

}

// ── Module state ──────────────────────────────────────────────────────────────

/** @type {MarblePhysicsWasmModule | null} */
let _wasmApi = null;
/** @type {WasmBatchRunner | null} */
let _wasmBatch = null;
/** @type {MarblePhysicsApi | null} */
let _physicsApi = null;
/** @type {Promise<boolean> | null} */
let _initPromise = null;
let _usingWasm = false;
/** @type {'pending' | 'wasm' | 'js-fallback'} */
let _physicsBackend = 'pending';

/**
 * @param {number} count
 * @returns {boolean}
 */
function shouldUseWasmHeapBatch(count) {
    return count >= WASM_HEAP_BATCH_MIN;
}

/** @returns {MarblePhysicsApi} */
function buildPhysicsApi() {
    if (_usingWasm && _wasmApi && _wasmBatch) {
        const wasmApi = _wasmApi;
        const wasmBatch = _wasmBatch;
        return {
            computeDopplerRate: wasmApi.computeDopplerRate.bind(wasmApi),
            computeForceField: (...args) => {
                const v = wasmBatch.computeForceFieldOut(...args);
                return vec3FromView(v);
            },
            computeForceFieldInto: (out, ...args) =>
                wasmBatch.computeForceFieldInto(out, ...args),
            computeSpringForce: (...args) => {
                wasmApi.computeSpringForceOut(wasmBatch._scalarOutPtr, ...args);
                const v = wasmBatch._scalarOutView;
                return vec3FromView(v);
            },
            computeSpringForceInto: (out, ...args) =>
                wasmBatch.computeSpringForceInto(out, ...args),
            closestPointOnSegment: (...args) => {
                wasmApi.closestPointOnSegmentOut(wasmBatch._scalarOutPtr, ...args);
                const v = wasmBatch._scalarOutView;
                return vec3FromView(v);
            },
            computeForceFieldsBatch: (positions, strengths, out, count, fieldX, fieldY, fieldZ,
                                      falloffExp, minDist, maxDist, softening = 0) => {
                if (shouldUseWasmHeapBatch(count)) {
                    wasmBatch.computeForceFieldsBatch(
                        positions, strengths, out, count,
                        fieldX, fieldY, fieldZ, falloffExp, minDist, maxDist, softening
                    );
                } else {
                    jsFallback.computeForceFieldsBatch(
                        positions, strengths, out, count,
                        fieldX, fieldY, fieldZ, falloffExp, minDist, maxDist, softening
                    );
                }
            },
        };
    }

    return jsFallback;
}

/**
 * Reusable TypedArray buffers for batched force-field work in JS or WASM paths.
 * Grow automatically when `ensure(count)` is called with a larger count.
 */
export class PhysicsBatchBuffers {
    constructor(initialCapacity = 64) {
        this.capacity = 0;
        this.positions = new Float32Array(0);
        this.strengths = new Float32Array(0);
        this.forces = new Float32Array(0);
        this.velocities = new Float32Array(0);
        this.anchors = new Float32Array(0);
        this.restLengths = new Float32Array(0);
        this.stiffnesses = new Float32Array(0);
        this.dampings = new Float32Array(0);
        this.p0 = new Float32Array(0);
        this.p1 = new Float32Array(0);
        this.queries = new Float32Array(0);
        this.ensure(initialCapacity);
    }

    /**
     * @param {number} count
     */
    ensure(count) {
        if (count <= this.capacity) return;
        this.capacity = count;
        this.positions = new Float32Array(count * 3);
        this.strengths = new Float32Array(count);
        this.forces = new Float32Array(count * 3);
        this.velocities = new Float32Array(count * 3);
        this.anchors = new Float32Array(count * 3);
        this.restLengths = new Float32Array(count);
        this.stiffnesses = new Float32Array(count);
        this.dampings = new Float32Array(count);
        this.p0 = new Float32Array(count * 3);
        this.p1 = new Float32Array(count * 3);
        this.queries = new Float32Array(count * 3);
    }
}

/** @returns {typeof globalThis} */
function getRuntimeGlobal() {
    return globalThis;
}

/**
 * @returns {boolean}
 */
function isWasmLoadForcedOff() {
    const runtime = getRuntimeGlobal();
    if (typeof window === 'undefined' && typeof self === 'undefined') return true;
    if (runtime.MARBLES_DISABLE_WASM_PHYSICS === true) return true;
    const search = runtime.location?.search ?? '';
    const params = new URLSearchParams(search);
    return params.get('wasmPhysics') === '0';
}

/**
 * @returns {Promise<boolean>}
 */
async function wasmArtifactsPresent() {
    if (typeof fetch === 'undefined') return false;
    try {
        const res = await fetch(WASM_BINARY_URL, { method: 'HEAD' });
        return res.ok;
    } catch {
        return false;
    }
}

function settleJsFallback(silent = false) {
    _wasmApi = null;
    _wasmBatch = null;
    _usingWasm = false;
    _physicsApi = jsFallback;
    _physicsBackend = 'js-fallback';
    if (!silent) {
        console.info('[WASM] MarblePhysics using JS fallbacks.');
    }
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Asynchronously loads and initialises the MarblePhysics WASM module.
 *
 * Safe to call multiple times — subsequent calls return the same promise.
 * Resolves to `true` if WASM loaded successfully, `false` if falling back
 * to JS.
 *
 * @returns {Promise<boolean>}
 */
export async function initMarblePhysicsWasm() {
    if (_initPromise) return _initPromise;

    _physicsBackend = 'pending';
    _initPromise = (async () => {
        try {
            if (isWasmLoadForcedOff()) {
                settleJsFallback(true);
                return false;
            }

            const artifactsPresent = await wasmArtifactsPresent();
            if (!artifactsPresent) {
                settleJsFallback(true);
                return false;
            }

            const moduleBase = globalThis.location?.href || 'http://localhost/';
            const moduleUrl = new URL(WASM_MODULE_URL, moduleBase).href;
            const moduleImport = await import(/* @vite-ignore */ moduleUrl);
            /** @type {{ default: () => Promise<MarblePhysicsWasmModule> }} */
            const MarblePhysicsModule = moduleImport;
            const instance = await MarblePhysicsModule.default();
            _wasmApi = instance;
            _wasmBatch = new WasmBatchRunner(instance);
            _usingWasm = true;
            _physicsApi = buildPhysicsApi();
            _physicsBackend = 'wasm';
            console.info('[WASM] MarblePhysics active (native C++)');
            const runtime = getRuntimeGlobal();
            runtime.dispatchEvent?.(new CustomEvent('marbles:physics-backend', {
                detail: { backend: 'wasm' },
            }));
            return true;
        } catch (err) {
            console.warn(
                '[WASM] MarblePhysics load failed — using JS fallbacks.',
                err instanceof Error ? err.message : err
            );
            settleJsFallback(true);
            const runtime = getRuntimeGlobal();
            runtime.dispatchEvent?.(new CustomEvent('marbles:physics-backend', {
                detail: { backend: 'js-fallback' },
            }));
            return false;
        }
    })();

    return _initPromise;
}

/**
 * Returns the active physics API object.
 *
 * Scalar and batch helpers share identical signatures whether WASM or JS is
 * active, so call-sites need no conditional logic.
 *
 * @returns {MarblePhysicsApi}
 */
export function getMarblePhysics() {
    if (!_physicsApi) _physicsApi = jsFallback;
    return _physicsApi;
}

/**
 * Returns `true` once `initMarblePhysicsWasm()` has resolved to a successfully
 * loaded WASM module, `false` otherwise.
 *
 * @returns {boolean}
 */
export function isWasmActive() {
    return _usingWasm;
}

/**
 * Returns the active MarblePhysics backend for telemetry and A/B overlays.
 *
 * @returns {'pending' | 'wasm' | 'js-fallback'}
 */
export function getPhysicsBackend() {
    return _physicsBackend;
}

// ── Sim kernels (gameplay forces that must replay bit for bit) ───────────────

/**
 * The scalar kernels v2 primitives call every fixed step (magnet, rail). A
 * ranked run pins one set for its whole length and records its `backend` in
 * the input track; the server verifier loads the same backend (the same
 * `.wasm` under Node, or the JS reference), so the forces replay exactly.
 * @typedef {object} SimKernels
 * @property {'wasm' | 'js'} backend
 * @property {(fx: number, fy: number, fz: number, mx: number, my: number, mz: number, strength: number, falloffExp: number, minDist: number, maxDist: number, softening?: number) => Vec3} computeForceField
 * @property {(mx: number, my: number, mz: number, ax: number, ay: number, az: number, restLength: number, stiffness: number, damping: number, vx: number, vy: number, vz: number) => Vec3} computeSpringForce
 * @property {(p0x: number, p0y: number, p0z: number, p1x: number, p1y: number, p1z: number, qx: number, qy: number, qz: number) => Vec3} closestPointOnSegment
 */

/** @type {Readonly<SimKernels>} The JS reference kernels (what the WASM build is parity-tested against). */
export const JS_SIM_KERNELS = Object.freeze({
    backend: /** @type {'js'} */ ('js'),
    computeForceField: (fx, fy, fz, mx, my, mz, strength, falloffExp, minDist, maxDist, softening = 0) =>
        computeForceFieldScalar(fx, fy, fz, mx, my, mz, strength, falloffExp, minDist, maxDist, softening),
    computeSpringForce: (mx, my, mz, ax, ay, az, restLength, stiffness, damping, vx, vy, vz) =>
        jsFallback.computeSpringForce(mx, my, mz, ax, ay, az, restLength, stiffness, damping, vx, vy, vz),
    closestPointOnSegment: (p0x, p0y, p0z, p1x, p1y, p1z, qx, qy, qz) =>
        jsFallback.closestPointOnSegment(p0x, p0y, p0z, p1x, p1y, p1z, qx, qy, qz),
});

/**
 * Sim kernels over a loaded MarblePhysics WASM instance (Embind `*Out` entry
 * points into a private scratch slot). The verifier calls this under Node.
 * @param {MarblePhysicsWasmModule} instance
 * @returns {SimKernels}
 */
export function createWasmSimKernels(instance) {
    const runner = new WasmBatchRunner(instance);
    const ptr = runner._scalarOutPtr;
    const view = runner._scalarOutView;
    return {
        backend: 'wasm',
        computeForceField: (fx, fy, fz, mx, my, mz, strength, falloffExp, minDist, maxDist, softening = 0) => {
            instance.computeForceFieldOut(ptr, fx, fy, fz, mx, my, mz, strength, falloffExp, minDist, maxDist, softening);
            return vec3FromView(view);
        },
        computeSpringForce: (mx, my, mz, ax, ay, az, restLength, stiffness, damping, vx, vy, vz) => {
            instance.computeSpringForceOut(ptr, mx, my, mz, ax, ay, az, restLength, stiffness, damping, vx, vy, vz);
            return vec3FromView(view);
        },
        closestPointOnSegment: (p0x, p0y, p0z, p1x, p1y, p1z, qx, qy, qz) => {
            instance.closestPointOnSegmentOut(ptr, p0x, p0y, p0z, p1x, p1y, p1z, qx, qy, qz);
            return vec3FromView(view);
        },
    };
}

/** @type {SimKernels | null} */
let _wasmSimKernels = null;

/**
 * The sim kernels for the active backend: WASM once it has loaded, the JS
 * reference otherwise (including while it is still loading). A ranked run
 * captures this once, after `initMarblePhysicsWasm()` settles.
 * @returns {SimKernels}
 */
export function getSimKernels() {
    if (_usingWasm && _wasmApi) {
        _wasmSimKernels ??= createWasmSimKernels(_wasmApi);
        return _wasmSimKernels;
    }
    return JS_SIM_KERNELS;
}

/** @internal Exported for unit tests and benchmarks. */
export const _testExports = {
    jsFallback,
    computeForceFieldScalar,
    WasmBatchRunner,
    isWasmLoadForcedOff,
    wasmArtifactsPresent,
    shouldUseWasmHeapBatch,
    settleJsFallback,
};
