// @ts-check
/**
 * Perf report schema — the one JSON shape shared by `?bench=<map>` runs
 * (`bench-mode.ts` → `window.benchResult` → `bench/results.json`) and the
 * player-facing "Copy perf report" button (`PerfMonitor.getPerfReport`).
 *
 * Pure: no DOM, no Filament. Safe to load from Node (scripts and tests).
 */

export const PERF_REPORT_SCHEMA = 'marbles.perf-report/1'

/**
 * @typedef {object} Stat
 * @property {number} p50
 * @property {number} p95
 * @property {number} p99
 * @property {number} max
 * @property {number} mean
 */

/**
 * One rendered frame. Every field except `frameMs`/`cpuMs` is optional: a
 * player-side report has no draw-call probe, a Chromium without the timer
 * query extension has no `gpuMs`.
 * @typedef {object} PerfFrame
 * @property {number} frameMs Wall time since the previous frame.
 * @property {number} cpuMs JS time spent producing the frame (logic + physics + sync + render submit).
 * @property {number} [logicMs] updateGameState (before the render pipeline).
 * @property {number} [physicsMs] Rapier step(s) inside the sync pass.
 * @property {number} [syncMs] Transform sync + Filament submit, physics included.
 * @property {number} [renderMs] `renderer.render()` alone.
 * @property {number | null} [gpuMs] EXT_disjoint_timer_query_webgl2 result for a recent frame.
 * @property {number} [drawCalls] GL draw calls issued this frame.
 */

/**
 * @typedef {object} PerfReportMeta
 * @property {string | null} levelId
 * @property {string} tier Quality tier.
 * @property {string} [deviceClass]
 * @property {string} [renderApi]
 * @property {string} [renderBackend]
 * @property {string} [gpuAdapter]
 * @property {string} [fallbackReason]
 * @property {string} [userAgent]
 * @property {Record<string, unknown>} [settings] Context profile / render scale actually in effect.
 * @property {Record<string, unknown>} [driver] How the run was driven (bench only).
 */

/**
 * @typedef {object} PerfCounts
 * @property {number} entities Renderable proxy count (`PerfMonitor.collectMetrics().renderablesProxy`).
 * @property {number} particles
 * @property {number} lights
 * @property {number} bodies
 */

const ZERO_STAT = Object.freeze({ p50: 0, p95: 0, p99: 0, max: 0, mean: 0 })

/**
 * @param {number} value
 * @param {number} [digits]
 * @returns {number}
 */
function round(value, digits = 3) {
    const scale = 10 ** digits
    return Math.round(value * scale) / scale
}

/**
 * Nearest-rank-below percentile (same convention as `PerfMonitor.getSummary`).
 * @param {readonly number[]} sorted ascending
 * @param {number} p 0..1
 * @returns {number}
 */
function pick(sorted, p) {
    if (!sorted.length) return 0
    const index = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)))
    return sorted[index] ?? 0
}

/**
 * @param {readonly number[]} values
 * @returns {Stat}
 */
export function summarize(values) {
    const finite = values.filter(Number.isFinite)
    if (!finite.length) return { ...ZERO_STAT }
    const sorted = [...finite].sort((a, b) => a - b)
    const mean = finite.reduce((sum, v) => sum + v, 0) / finite.length
    return {
        p50: round(pick(sorted, 0.5)),
        p95: round(pick(sorted, 0.95)),
        p99: round(pick(sorted, 0.99)),
        max: round(sorted[sorted.length - 1] ?? 0),
        mean: round(mean),
    }
}

/**
 * @param {readonly PerfFrame[]} frames
 * @param {(frame: PerfFrame) => number | null | undefined} read
 * @returns {number[]}
 */
function column(frames, read) {
    /** @type {number[]} */
    const out = []
    for (const frame of frames) {
        const v = read(frame)
        if (typeof v === 'number' && Number.isFinite(v)) out.push(v)
    }
    return out
}

/**
 * @param {readonly PerfFrame[]} frames
 * @param {PerfReportMeta & { durationSec?: number, counts?: Partial<PerfCounts> | null, heapMB?: { start: number, end: number, max: number } | null }} input
 */
export function buildPerfReport(frames, input) {
    const gpu = column(frames, f => f.gpuMs)
    const drawCalls = column(frames, f => f.drawCalls)
    const durationSec = input.durationSec ?? frames.reduce((sum, f) => sum + f.frameMs, 0) / 1000
    return {
        schema: PERF_REPORT_SCHEMA,
        createdAt: new Date().toISOString(),
        levelId: input.levelId,
        tier: input.tier,
        deviceClass: input.deviceClass ?? 'unknown',
        renderer: {
            api: input.renderApi ?? 'unknown',
            backend: input.renderBackend ?? 'unknown',
            adapter: input.gpuAdapter ?? 'unknown',
            fallbackReason: input.fallbackReason ?? '',
        },
        userAgent: input.userAgent ?? '',
        settings: input.settings ?? {},
        driver: input.driver ?? {},
        frames: frames.length,
        durationSec: round(durationSec, 2),
        avgFps: round(frames.length / Math.max(durationSec, 0.001), 1),
        /** Wall time between frames: vsync / throttling included. */
        frameIntervalMs: summarize(column(frames, f => f.frameMs)),
        /** JS time per frame — the number the perf budget ratchets. */
        cpuMs: summarize(column(frames, f => f.cpuMs)),
        logicMs: summarize(column(frames, f => f.logicMs)),
        physicsMs: summarize(column(frames, f => f.physicsMs)),
        syncMs: summarize(column(frames, f => f.syncMs)),
        renderMs: summarize(column(frames, f => f.renderMs)),
        /** `null` when the browser has no GPU timer query (SwiftShader, Safari, Firefox). */
        gpuMs: gpu.length ? summarize(gpu) : null,
        /** `null` when no draw-call probe was installed (player reports). */
        drawCalls: drawCalls.length ? summarize(drawCalls) : null,
        counts: input.counts ?? null,
        heapMB: input.heapMB ?? null,
    }
}

/** @typedef {ReturnType<typeof buildPerfReport>} PerfReport */
