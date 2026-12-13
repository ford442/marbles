// @ts-check
/**
 * First-launch starting point for the auto-quality governor, from bench data.
 *
 * `scripts/bench-levels.mjs --update` writes `tier-bench.json`: the median p95
 * CPU frame time per quality tier over every shipped map, measured on the CI
 * reference rig. On a player's first launch (no governor history) that is the
 * best guess we have of what a tier costs, so instead of rendering 20+ bad
 * frames at step 0 on a phone, the governor starts a few downshift steps in.
 * The live p95 loop takes over from the first frame and corrects it either way.
 *
 * The two constants below are ASSUMPTIONS, not measurements — they translate
 * "reference-rig CPU ms" into "this device" and "one governor step" into a
 * saving. Replace them with data from real devices (`--gpu` bench runs, Settings
 * → Copy perf report) when it exists. Pure: Node-testable.
 */

/** How many times slower than the CI rig a device class's main thread is assumed to be. */
export const DEVICE_SLOWDOWN = Object.freeze({ mobile: 3, 'desktop-low': 1.6, desktop: 1 })

/** Share of the frame-time target the JS side of a frame may use (the rest is GPU wait, browser, compositor). */
export const CPU_SHARE_OF_TARGET = 0.5

/** Assumed fraction of CPU frame time each downshift step sheds. */
export const STEP_SAVING = 0.1

/** A guess never starts deeper than this; the live governor goes further if it must. */
export const MAX_SEED_STEP = 3

/**
 * @typedef {{ environment?: string | null, tiers?: Record<string, { p95CpuMs?: number } | undefined> }} TierBench
 */

/**
 * @param {{ tier: string, deviceClass: string, targetFrameMs: number, table: TierBench | null | undefined }} input
 * @returns {{ step: number, predictedP95Ms: number | null }} `step` 0 when there is no data for the tier.
 */
export function seedStepFromBench({ tier, deviceClass, targetFrameMs, table }) {
    const benchP95 = table?.tiers?.[tier]?.p95CpuMs
    if (typeof benchP95 !== 'number' || !(benchP95 > 0) || !(targetFrameMs > 0)) return { step: 0, predictedP95Ms: null }
    const slowdown = /** @type {Record<string, number>} */ (DEVICE_SLOWDOWN)[deviceClass] ?? 1
    const predictedP95Ms = benchP95 * slowdown
    const budget = targetFrameMs * CPU_SHARE_OF_TARGET
    if (predictedP95Ms <= budget) return { step: 0, predictedP95Ms }
    const step = Math.ceil(Math.log(predictedP95Ms / budget) / -Math.log(1 - STEP_SAVING))
    return { step: Math.min(MAX_SEED_STEP, Math.max(0, step)), predictedP95Ms }
}

/**
 * Median-over-maps p95 CPU per tier from bench runs (what `--update` stores).
 * @param {ReadonlyArray<{ tier: string, cpuMs: { p95: number } }>} runs
 * @returns {Record<string, { p95CpuMs: number, maps: number }>}
 */
export function tierTableFromRuns(runs) {
    /** @type {Record<string, number[]>} */
    const byTier = {}
    for (const run of runs) (byTier[run.tier] ??= []).push(run.cpuMs.p95)
    /** @type {Record<string, { p95CpuMs: number, maps: number }>} */
    const out = {}
    for (const [tier, values] of Object.entries(byTier)) {
        const sorted = [...values].sort((a, b) => a - b)
        const mid = sorted.length >> 1
        const median = sorted.length % 2 ? sorted[mid] ?? 0 : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
        out[tier] = { p95CpuMs: Number(median.toFixed(3)), maps: values.length }
    }
    return out
}
