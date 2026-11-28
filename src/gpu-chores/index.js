// @ts-check
/**
 * gpu-chores — reusable GPU job helpers (Tier B of the cross-app rollout).
 *
 * Scope: generic "scan this buffer / compact the survivors / reduce it"
 * work that looks the same in every app. Domain compute stays where it is —
 * `src/webgpu/shaders/particle-integrate.wgsl`, the noise texture kernel and
 * marble physics authority are all still marbles-owned.
 *
 * Backend order is WebGPU -> WASM/JS. WebGL2 is deliberately absent: Filament
 * already holds the WebGL2 context, and standing a second live GPU API next to
 * it on the same working set is the driver/VRAM risk this rollout avoids. When
 * no WebGPU device has been handed over, chores simply run on the CPU.
 *
 * @example
 * const { count, indices } = await runJob({
 *     op: 'compact_f32', data: aliveFlags, threshold: 0.5, prefer: 'auto',
 * });
 */

import { breadcrumb, clearBreadcrumbs, isGpuComputeDisabled } from './detect.js';
import { batchedDistanceCpu, compactF32Cpu, prefixSumU32Cpu, reduceF32Cpu } from './cpu-jobs.js';

export {
    batchedDistanceCpu,
    compactF32Cpu,
    prefixSumCpu,
    prefixSumU32Cpu,
    reduceF32Cpu,
    reduceIdentity,
} from './cpu-jobs.js';
export {
    breadcrumb,
    getBreadcrumbs,
    isGpuComputeDisabled,
    isWebGLOnlySession,
    CHORES_WORKGROUP_SIZE,
} from './detect.js';

/** Ops this module answers to. */
export const CHORE_OPS = ['reduce_f32', 'compact_f32', 'batched_distance', 'prefix_sum_u32'];

/** @typedef {'auto' | 'gpu' | 'cpu'} JobPreference */
/** @typedef {'webgpu' | 'cpu' | 'none'} ChoresBackend */
/** @typedef {import('./cpu-jobs.js').ReduceOp} ReduceOp */

/**
 * `reduce_f32`: fold `data[0..count)` with `reduce`.
 * @typedef {object} ReduceJob
 * @property {'reduce_f32'} op
 * @property {JobPreference} [prefer]
 * @property {Float32Array | GPUBuffer} data A `GPUBuffer` only works on the GPU path.
 * @property {number} [count]
 * @property {ReduceOp} [reduce]
 */

/**
 * `compact_f32`: ascending indices whose flag is `>= threshold`.
 * @typedef {object} CompactJob
 * @property {'compact_f32'} op
 * @property {JobPreference} [prefer]
 * @property {Float32Array | GPUBuffer} data A `GPUBuffer` only works on the GPU path.
 * @property {number} [count]
 * @property {number} [threshold]
 * @property {boolean} [readIndices] GPU only: `false` keeps the index list on the GPU.
 * @property {'above' | 'below'} [keep] `above` (default) keeps `>= threshold`; `below` keeps `< threshold`.
 * @property {Uint32Array} [out] CPU only: reusable output.
 */

/**
 * `batched_distance`: distance from `origin` to each packed xyz point.
 * @typedef {object} DistanceJob
 * @property {'batched_distance'} op
 * @property {JobPreference} [prefer]
 * @property {Float32Array} points
 * @property {ArrayLike<number>} [origin]
 * @property {boolean} [squared]
 * @property {boolean} [readDistances] GPU only: `false` keeps the distances on the GPU
 *     (`distances` is null; feed `gpuBuffer` to the next job).
 * @property {Float32Array} [out] CPU only: reusable output.
 */

/**
 * `prefix_sum_u32`: exclusive (default) or inclusive running sum of u32 values.
 * Wraps on overflow, identically on both backends.
 * @typedef {object} PrefixSumJob
 * @property {'prefix_sum_u32'} op
 * @property {JobPreference} [prefer]
 * @property {Uint32Array | GPUBuffer} data A `GPUBuffer` only works on the GPU path.
 * @property {number} [count]
 * @property {boolean} [inclusive]
 * @property {boolean} [readValues] GPU only: `false` keeps the scanned values on the GPU.
 * @property {Uint32Array} [out] CPU only: reusable output.
 */

/** @typedef {ReduceJob | CompactJob | DistanceJob | PrefixSumJob} ChoreJob */

/** @typedef {{ backend: 'cpu' | 'webgpu', value: number }} ReduceResult */
/**
 * `indices` is null only on the GPU path with `readIndices: false` or no survivors;
 * `gpuBuffer` is the GPU-resident index list (null on the CPU).
 * @typedef {{ backend: 'cpu' | 'webgpu', indices: Uint32Array | null, count: number, gpuBuffer: GPUBuffer | null }} CompactResult
 */
/**
 * `distances` is null only on the GPU path with `readDistances: false`;
 * `gpuBuffer` is the GPU-resident distance list (null on the CPU).
 * @typedef {{ backend: 'cpu' | 'webgpu', distances: Float32Array | null, gpuBuffer: GPUBuffer | null }} DistanceResult
 */
/**
 * `values` is null only on the GPU path with `readValues: false`.
 * @typedef {{ backend: 'cpu' | 'webgpu', values: Uint32Array | null, total: number, gpuBuffer: GPUBuffer | null }} PrefixSumResult
 */
/** @typedef {ReduceResult | CompactResult | DistanceResult | PrefixSumResult} ChoreResult */

/**
 * The GPU backend surface `runJob` drives (`WebGPUChoresBackend`, or a test double).
 * @typedef {Pick<import('./webgpu-jobs.js').WebGPUChoresBackend, 'reduceF32' | 'compactF32' | 'batchedDistance' | 'prefixSumU32' | 'dispose'>} ChoresGpuBackend
 */

/** @type {GPUDevice | null} */
let adoptedDevice = null;
/** @type {ChoresGpuBackend | null} */
let gpuBackend = null;
/** @type {Promise<ChoresGpuBackend | null> | null} */
let gpuBackendPromise = null;
/** @type {ChoresBackend} */
let lastBackend = 'none';

const stats = { gpuJobs: 0, cpuJobs: 0, gpuFallbacks: 0 };

/**
 * GPU jobs run one at a time. Each op reuses keyed scratch buffers
 * (`compact:indices`, `dist:out`, ...), so two callers interleaving on the
 * queue — the particle alive-prune and the marble culler both compact — would
 * otherwise read each other's results.
 * @type {Promise<unknown>}
 */
let gpuQueue = Promise.resolve();

/**
 * `String(err?.message ?? err)` for an unknown thrown value.
 * @param {unknown} err
 * @returns {string}
 */
function errorMessage(err) {
    const message = typeof err === 'object' && err !== null && 'message' in err ? err.message : undefined;
    return String(message ?? err);
}

/**
 * Error for a descriptor whose `op` matched no case.
 * @param {{ op: unknown }} job
 * @returns {Error}
 */
function unknownOpError(job) {
    return new Error(`[gpu-chores] unknown op "${String(job.op)}"`);
}

/**
 * CPU kernels need host memory. A GPU-resident buffer has no `length`; before
 * this check it silently produced an empty result (zero survivors, identity
 * reduce) instead of failing, so callers pruned everything.
 *
 * @param {string} op
 * @param {Float32Array | GPUBuffer} data
 * @returns {Float32Array | readonly number[]}
 */
function hostData(op, data) {
    if (data instanceof Float32Array || Array.isArray(data)) return data;
    throw new Error(`[gpu-chores] ${op} on the CPU needs host data, not a GPU-resident buffer`);
}

/**
 * @param {string} op
 * @param {Uint32Array | GPUBuffer} data
 * @returns {Uint32Array | readonly number[]}
 */
function hostU32(op, data) {
    if (data instanceof Uint32Array || Array.isArray(data)) return data;
    throw new Error(`[gpu-chores] ${op} on the CPU needs host data, not a GPU-resident buffer`);
}

/**
 * Adopt a device the renderer already owns. Chores never create one, and never
 * destroy the one they are lent.
 *
 * @param {GPUDevice | null} device
 * @returns {boolean} true when the device was taken up.
 */
export function adoptDevice(device) {
    if (!device) return false;
    if (adoptedDevice === device) return true;
    releaseDevice();
    adoptedDevice = device;
    breadcrumb('device-adopted', { source: 'renderer' });
    void device.lost?.then((info) => {
        if (adoptedDevice !== device) return;
        breadcrumb('device-lost', { reason: info?.reason ?? 'unknown' });
        releaseDevice();
    });
    return true;
}

/**
 * Drop the adopted device and tear down chores-owned GPU resources. The device
 * itself is left alone — its owner disposes it.
 *
 * @param {GPUDevice | null} [device] When given, only release if chores still
 *     hold this device — a stale owner must not drop a replacement adopted
 *     after a device-loss recovery.
 * @returns {void}
 */
export function releaseDevice(device) {
    if (device !== undefined && device !== adoptedDevice) return;
    if (gpuBackend) {
        gpuBackend.dispose();
        gpuBackend = null;
    }
    gpuBackendPromise = null;
    adoptedDevice = null;
}

/**
 * The backend the next `prefer: 'auto'` job would pick.
 *
 * @returns {ChoresBackend}
 */
export function getChoresBackend() {
    if (isGpuComputeDisabled()) return 'cpu';
    return adoptedDevice ? 'webgpu' : 'cpu';
}

/**
 * The backend the most recent job actually ran on, plus job counters.
 *
 * @returns {{ backend: ChoresBackend, gpuJobs: number, cpuJobs: number, gpuFallbacks: number }}
 */
export function getChoresStats() {
    return { backend: lastBackend, ...stats };
}

/**
 * @param {JobPreference} prefer
 * @returns {boolean}
 */
function shouldTryGpu(prefer) {
    if (prefer === 'cpu') return false;
    if (isGpuComputeDisabled()) return false;
    // A WebGL-only session never hands a device over, so this is also what keeps
    // chores off a second, dual-hot GPU API: `prefer: 'gpu'` cannot conjure one.
    return adoptedDevice !== null;
}

/**
 * @returns {Promise<ChoresGpuBackend | null>}
 */
async function ensureGpuBackend() {
    if (gpuBackend) return gpuBackend;
    if (!adoptedDevice) return null;
    if (!gpuBackendPromise) {
        const device = adoptedDevice;
        gpuBackendPromise = import('./webgpu-jobs.js')
            .then((mod) => {
                if (adoptedDevice !== device) return null;
                const backend = new mod.WebGPUChoresBackend(device);
                gpuBackend = backend;
                breadcrumb('webgpu-backend-ready');
                return backend;
            })
            .catch((/** @type {unknown} */ err) => {
                breadcrumb('webgpu-backend-load-failed', { message: errorMessage(err) });
                return null;
            });
    }
    return gpuBackendPromise;
}

/**
 * @param {ChoreJob} job
 * @returns {Promise<ChoreResult>}
 */
async function runOnCpu(job) {
    stats.cpuJobs += 1;
    lastBackend = 'cpu';
    switch (job.op) {
        case 'reduce_f32': {
            const data = hostData(job.op, job.data);
            const count = job.count ?? data.length;
            return { backend: 'cpu', value: reduceF32Cpu(data, job.reduce ?? 'sum', count) };
        }
        case 'compact_f32': {
            const data = hostData(job.op, job.data);
            const count = job.count ?? data.length;
            const result = compactF32Cpu(data, job.threshold ?? 0.5, count, job.out, job.keep ?? 'above');
            return {
                backend: 'cpu',
                indices: result.indices.subarray(0, result.count),
                count: result.count,
                gpuBuffer: null,
            };
        }
        case 'batched_distance': {
            return {
                backend: 'cpu',
                distances: batchedDistanceCpu(job.points, job.origin ?? [0, 0, 0], {
                    squared: job.squared === true,
                    ...(job.out ? { out: job.out } : {}),
                }),
                gpuBuffer: null,
            };
        }
        case 'prefix_sum_u32': {
            const data = hostU32(job.op, job.data);
            const result = prefixSumU32Cpu(data, {
                inclusive: job.inclusive === true,
                ...(job.count !== undefined ? { count: job.count } : {}),
                ...(job.out ? { out: job.out } : {}),
            });
            const n = Math.max(0, Math.min(job.count ?? data.length, data.length));
            return { backend: 'cpu', values: result.values.subarray(0, n), total: result.total, gpuBuffer: null };
        }
        default:
            throw unknownOpError(job);
    }
}

/**
 * Element count for a GPU job: explicit, or the host array's length. A
 * GPU-resident buffer has no length, so it must come with `count` (without
 * one the kernels used to be sized from `undefined`).
 *
 * @param {Float32Array | Uint32Array | GPUBuffer} data
 * @param {number | undefined} count
 * @returns {number}
 */
function gpuCount(data, count) {
    if (count !== undefined && count !== null) return count;
    if (data instanceof Float32Array || data instanceof Uint32Array) return data.length;
    throw new Error('[gpu-chores] `count` is required when data is a GPU-resident buffer');
}

/**
 * @param {ChoresGpuBackend} backend
 * @param {ChoreJob} job
 * @returns {Promise<ChoreResult>}
 */
async function runOnGpu(backend, job) {
    switch (job.op) {
        case 'reduce_f32': {
            const count = gpuCount(job.data, job.count);
            const value = await backend.reduceF32({
                data: job.data,
                count,
                reduce: job.reduce ?? 'sum',
            });
            return { backend: 'webgpu', value };
        }
        case 'compact_f32': {
            const count = gpuCount(job.data, job.count);
            const result = await backend.compactF32({
                data: job.data,
                count,
                threshold: job.threshold ?? 0.5,
                readIndices: job.readIndices !== false,
                keep: job.keep ?? 'above',
            });
            return { backend: 'webgpu', ...result };
        }
        case 'batched_distance': {
            const result = await backend.batchedDistance({
                points: job.points,
                origin: job.origin ?? [0, 0, 0],
                squared: job.squared === true,
                readDistances: job.readDistances !== false,
            });
            return { backend: 'webgpu', ...result };
        }
        case 'prefix_sum_u32': {
            const count = gpuCount(job.data, job.count);
            const result = await backend.prefixSumU32({
                data: job.data,
                count,
                inclusive: job.inclusive === true,
                readValues: job.readValues !== false,
            });
            return { backend: 'webgpu', ...result };
        }
        default:
            throw unknownOpError(job);
    }
}

/**
 * Run a chore. Shared API across the rollout: `runJob({ op, prefer: 'auto' })`.
 *
 * Ops:
 * - `reduce_f32`      `{ data, count?, reduce: 'sum'|'min'|'max' }` -> `{ value }`
 * - `compact_f32`     `{ data, count?, threshold?, readIndices? }`
 *                     -> `{ indices, count, gpuBuffer }`
 * - `batched_distance` `{ points, origin, squared?, readDistances? }` -> `{ distances, gpuBuffer }`
 * - `prefix_sum_u32`  `{ data, count?, inclusive?, readValues? }` -> `{ values, total, gpuBuffer }`
 *
 * `data` may be a `Float32Array` or, on the GPU path, a `GPUBuffer` that is
 * already resident — in which case nothing is uploaded and only the count is
 * read back (pass `readIndices: false` to keep the index list on the GPU too).
 *
 * A GPU failure is never fatal: the job is retried on the CPU and a breadcrumb
 * records why.
 *
 * @overload
 * @param {ReduceJob} job
 * @returns {Promise<ReduceResult>}
 */
/**
 * @overload
 * @param {CompactJob} job
 * @returns {Promise<CompactResult>}
 */
/**
 * @overload
 * @param {DistanceJob} job
 * @returns {Promise<DistanceResult>}
 */
/**
 * @overload
 * @param {PrefixSumJob} job
 * @returns {Promise<PrefixSumResult>}
 */
/**
 * @param {ChoreJob} job
 * @returns {Promise<ChoreResult>}
 */
export async function runJob(job) {
    if (!job || typeof job.op !== 'string') {
        throw new Error('[gpu-chores] runJob requires an { op } descriptor');
    }
    const prefer = job.prefer ?? 'auto';

    if (!shouldTryGpu(prefer)) {
        return runOnCpu(job);
    }

    const backend = await ensureGpuBackend();
    if (!backend) {
        breadcrumb('gpu-unavailable', { op: job.op });
        return runOnCpu(job);
    }

    try {
        const run = gpuQueue.then(() => runOnGpu(backend, job));
        gpuQueue = run.catch(() => undefined);
        const result = await run;
        stats.gpuJobs += 1;
        lastBackend = 'webgpu';
        return result;
    } catch (err) {
        stats.gpuFallbacks += 1;
        breadcrumb('gpu-job-failed', { op: job.op, message: errorMessage(err) });
        const hostInput = job.op === 'batched_distance' ? job.points : job.data;
        if (hostInput instanceof Float32Array || hostInput instanceof Uint32Array) {
            return runOnCpu(job);
        }
        throw err;
    }
}

/** @internal Exported for unit tests. */
export const _testExports = {
    clearBreadcrumbs,
    resetStats() {
        stats.gpuJobs = 0;
        stats.cpuJobs = 0;
        stats.gpuFallbacks = 0;
        lastBackend = 'none';
    },
    /** @param {ChoresGpuBackend | null} backend */
    setGpuBackendForTest(backend) {
        gpuBackend = backend;
        gpuBackendPromise = backend ? Promise.resolve(backend) : null;
    },
    getAdoptedDevice() {
        return adoptedDevice;
    },
};
