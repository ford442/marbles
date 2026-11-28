// @ts-check
/**
 * GpuMarbleCuller — distance culling for marbles, batched through gpu-chores.
 *
 * `CullingManager.isVisible()` is synchronous and per entity, which is fine for
 * a handful of rivals but means hundreds of marbles each cost a JS distance
 * test, a transform sync and a LOD pass every frame. This culler instead runs
 * one batch per interval:
 *
 *   batched_distance (squared, resident on the GPU)
 *     -> compact_f32 (keep: 'below' hideDist^2)
 *     -> survivor indices = marbles in range
 *
 * On WebGPU the distance buffer never leaves the GPU; only the survivor count
 * and index list are read back. Without an adopted device the same two jobs
 * run on the CPU (WASM/JS), with identical results. The survivor list is
 * GPU-resident (`lastVisibleBuffer`, valid until the next `compact_f32` job)
 * for a future WebGPU main pass to feed `drawIndexedIndirect` directly; on
 * WebGL2, which has no indirect draws, it drives scene membership instead.
 *
 * Results land one or more frames late (one job in flight at a time), so
 * hiding needs `HIDE_STREAK` consecutive out-of-range results while showing
 * is immediate — a late result can delay a hide, never pop a marble out.
 * The player marble is never culled.
 */

import { adoptDevice, getChoresBackend, runJob } from '../gpu-chores/index.js';
import { getProbedDevice } from '../webgpu/boot-probe.js';

/** @typedef {import('../types/game-state.ts').MarbleObject} MarbleObject */
/** @typedef {import('../types/frame-host.ts').FrameState} FrameState */
/** @typedef {import('../types/engine-context.ts').EngineContext} EngineContext */

/**
 * @typedef {Pick<FrameState, 'marbles' | 'playerMarble' | '_cameraState'>
 *     & Pick<EngineContext, 'scene'>
 *     & Pick<import('../game/systems/physics-world.ts').PhysicsWorldHost, 'rendererType'>} GpuMarbleCullerHost
 */

/** @typedef {'auto' | 'gpu' | 'cpu' | 'off'} GpuCullMode */

/**
 * @typedef {object} GpuMarbleCullStats
 * @property {GpuCullMode} mode
 * @property {boolean} active
 * @property {'webgpu' | 'cpu' | 'off'} backend
 * @property {number} candidates
 * @property {number} visible
 * @property {number} hidden
 * @property {number} passes
 * @property {number} lastPassMs
 * @property {number} failures
 */

/** Below this many non-player marbles the per-entity path is cheaper. */
export const GPU_CULL_MIN_MARBLES = 64;
/** Hide radius in metres (CullingManager's dynamic `hideDist`). */
export const GPU_CULL_HIDE_DIST = 230;
/** Minimum time between passes. */
export const GPU_CULL_INTERVAL_MS = 50;
/** Consecutive out-of-range results before a marble is hidden. */
export const HIDE_STREAK = 3;

/**
 * `?gpuCull=0|off` disables, `?gpuCull=gpu` adopts the boot probe's device into
 * gpu-chores (opt-in, like `?webgpuParticles=1`), `?gpuCull=cpu` forces the
 * CPU jobs, `?gpuCull=1` forces the culler on at any marble count.
 *
 * @param {string} search
 * @returns {{ mode: GpuCullMode, forced: boolean }}
 */
export function parseGpuCullParam(search) {
    const raw = (new URLSearchParams(search).get('gpuCull') || '').toLowerCase();
    if (raw === '0' || raw === 'off' || raw === 'false') return { mode: 'off', forced: false };
    if (raw === 'gpu' || raw === 'webgpu') return { mode: 'gpu', forced: true };
    if (raw === 'cpu') return { mode: 'cpu', forced: true };
    if (raw === '1' || raw === 'true' || raw === 'on') return { mode: 'auto', forced: true };
    return { mode: 'auto', forced: false };
}

/**
 * Pack candidate positions into a reusable xyz buffer.
 *
 * @param {readonly MarbleObject[]} marbles
 * @param {Float32Array} out At least `marbles.length * 3` floats.
 * @returns {Float32Array}
 */
export function packMarblePositions(marbles, out) {
    for (let i = 0; i < marbles.length; i++) {
        const m = /** @type {MarbleObject} */ (marbles[i]);
        const t = m.rigidBody.translation();
        const b = i * 3;
        out[b] = t.x;
        out[b + 1] = t.y;
        out[b + 2] = t.z;
    }
    return out.subarray(0, marbles.length * 3);
}

export class GpuMarbleCuller {
    /**
     * @param {GpuMarbleCullerHost} game
     * @param {{ search?: string, hideDist?: number, minMarbles?: number, intervalMs?: number }} [options]
     */
    constructor(game, options = {}) {
        this.game = game;
        const search = options.search ?? (typeof window !== 'undefined' ? window.location.search : '');
        const { mode, forced } = parseGpuCullParam(search);
        /** @type {GpuCullMode} */
        this.mode = mode;
        this.forced = forced;
        this.hideDist = options.hideDist ?? GPU_CULL_HIDE_DIST;
        this.minMarbles = forced ? 1 : (options.minMarbles ?? GPU_CULL_MIN_MARBLES);
        this.intervalMs = options.intervalMs ?? GPU_CULL_INTERVAL_MS;
        /** @type {Promise<void> | null} */
        this._inflight = null;
        this._lastPassAt = -Infinity;
        this._points = new Float32Array(0);
        /** @type {Set<MarbleObject>} */
        this._hidden = new Set();
        /** @type {WeakMap<MarbleObject, number>} */
        this._farStreak = new WeakMap();
        /** @type {GPUBuffer | null} GPU-resident survivor indices from the last WebGPU pass. */
        this.lastVisibleBuffer = null;
        /** @type {GpuMarbleCullStats} */
        this.stats = {
            mode,
            active: false,
            backend: 'off',
            candidates: 0,
            visible: 0,
            hidden: 0,
            passes: 0,
            lastPassMs: 0,
            failures: 0,
        };
        this._deviceAdopted = false;
    }

    /** @returns {'auto' | 'gpu' | 'cpu'} */
    _prefer() {
        if (this.mode === 'cpu') return 'cpu';
        if (this.mode === 'gpu') return 'gpu';
        return 'auto';
    }

    /** @returns {boolean} */
    _shouldRun() {
        const g = this.game;
        if (this.mode === 'off' || g.rendererType === 'simple-webgl') return false;
        return (g.marbles?.length ?? 0) - 1 >= this.minMarbles;
    }

    /**
     * Call once per frame before marble transforms are synced. Never blocks:
     * it applies a finished pass and starts the next one when due.
     *
     * @param {number} now ms
     * @returns {void}
     */
    update(now) {
        const g = this.game;
        const player = g.playerMarble;
        if (player && this._hidden.has(player)) this._show(player);

        if (!this._shouldRun()) {
            if (this.stats.active) this.restoreAll();
            this.stats.active = false;
            this.stats.backend = 'off';
            return;
        }
        this.stats.active = true;
        if (this._inflight || now - this._lastPassAt < this.intervalMs) return;
        const eye = g._cameraState?.eye;
        if (!eye) return;

        if (this.mode === 'gpu' && !this._deviceAdopted) {
            // The boot probe's device, never a new one (gpu-chores contract).
            this._deviceAdopted = adoptDevice(getProbedDevice());
        }

        const candidates = g.marbles.filter((m) => m !== player);
        if (this._points.length < candidates.length * 3) {
            this._points = new Float32Array(Math.ceil(candidates.length * 1.5) * 3);
        }
        const points = packMarblePositions(candidates, this._points);
        this._lastPassAt = now;
        const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
        this._inflight = this._runPass(points, candidates.length, [eye[0] ?? 0, eye[1] ?? 0, eye[2] ?? 0])
            .then((visible) => {
                this._apply(candidates, visible);
                const finished = typeof performance !== 'undefined' ? performance.now() : Date.now();
                this.stats.lastPassMs = finished - started;
                this.stats.passes += 1;
            })
            .catch((err) => {
                // A failed pass culls nothing; a resident-buffer GPU job has no
                // CPU retry, so drop to the CPU path for the rest of the session.
                this.stats.failures += 1;
                if (this.mode !== 'cpu') {
                    console.warn('[GpuMarbleCuller] pass failed, switching to CPU jobs:', err);
                    this.mode = 'cpu';
                }
            })
            .finally(() => {
                this._inflight = null;
            });
    }

    /**
     * @param {Float32Array} points
     * @param {number} count
     * @param {readonly number[]} origin
     * @returns {Promise<Uint32Array>} Ascending indices of in-range candidates.
     */
    async _runPass(points, count, origin) {
        const prefer = this._prefer();
        const dist = await runJob({
            op: 'batched_distance',
            prefer,
            points,
            origin,
            squared: true,
            readDistances: false,
        });
        const onGpu = dist.backend === 'webgpu' && dist.gpuBuffer && !dist.distances;
        const data = onGpu ? /** @type {GPUBuffer} */ (dist.gpuBuffer) : /** @type {Float32Array} */ (dist.distances);
        const compact = await runJob({
            op: 'compact_f32',
            prefer: onGpu ? prefer : 'cpu',
            data,
            count,
            threshold: this.hideDist * this.hideDist,
            keep: 'below',
        });
        this.stats.backend = compact.backend;
        this.lastVisibleBuffer = compact.gpuBuffer;
        return compact.indices ?? new Uint32Array(0);
    }

    /**
     * @param {readonly MarbleObject[]} candidates The snapshot the pass ran on.
     * @param {Uint32Array} visibleIndices
     * @returns {void}
     */
    _apply(candidates, visibleIndices) {
        const g = this.game;
        // The level may have reloaded while the pass was in flight.
        const live = new Set(g.marbles);
        for (const m of this._hidden) {
            if (!live.has(m)) this._hidden.delete(m);
        }
        const inRange = new Uint8Array(candidates.length);
        for (const i of visibleIndices) inRange[i] = 1;

        for (let i = 0; i < candidates.length; i++) {
            const m = /** @type {MarbleObject} */ (candidates[i]);
            if (!live.has(m) || m === g.playerMarble) continue;
            if (inRange[i]) {
                this._farStreak.set(m, 0);
                if (this._hidden.has(m)) this._show(m);
            } else {
                const streak = (this._farStreak.get(m) ?? 0) + 1;
                this._farStreak.set(m, streak);
                if (streak >= HIDE_STREAK && !this._hidden.has(m)) this._hide(m);
            }
        }
        this.stats.candidates = candidates.length;
        this.stats.visible = visibleIndices.length;
        this.stats.hidden = this._hidden.size;
        if (typeof window !== 'undefined') window.gpuMarbleCullStats = { ...this.stats, choresBackend: getChoresBackend() };
    }

    /** @param {MarbleObject} m */
    _hide(m) {
        this.game.scene?.remove(m.entity);
        m._gpuCulled = true;
        this._hidden.add(m);
    }

    /** @param {MarbleObject} m */
    _show(m) {
        this.game.scene?.addEntity(m.entity);
        m._gpuCulled = false;
        this._hidden.delete(m);
    }

    /** Put every hidden (still live) marble back in the scene. */
    restoreAll() {
        const live = new Set(this.game.marbles);
        for (const m of [...this._hidden]) {
            if (live.has(m)) this._show(m);
            else this._hidden.delete(m);
        }
        this.stats.hidden = 0;
    }

    /** Level change: forget per-marble state (the old marbles are destroyed). */
    reset() {
        this._hidden.clear();
        this._farStreak = new WeakMap();
        this._lastPassAt = -Infinity;
        this.stats.hidden = 0;
        this.stats.candidates = 0;
        this.stats.visible = 0;
    }
}
