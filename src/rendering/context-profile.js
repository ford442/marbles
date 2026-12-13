// @ts-check
/**
 * ContextProfile — the one place GPU context creation is decided.
 *
 * Before this module the WebGL2 attributes (`getWebGLContextOptions`), the
 * WebGPU adapter preference (`toWebGPUPowerPreference`) and the MSAA/TAA
 * choice (duplicated in `init/settings.ts` and `zone-setup/environment.ts`)
 * were derived independently. A profile is keyed by quality tier and device
 * class and carries all three, so Filament's context, the WebGPU boot probe
 * and the View's anti-aliasing can no longer disagree.
 *
 * No DOM or Filament imports: safe to load from Node tests.
 */

/** MSAA sample count used when TAA is off. */
export const DEFAULT_MSAA_SAMPLE_COUNT = 4

/** @typedef {'low' | 'medium' | 'high' | 'ultra'} QualityTier */
/**
 * - `mobile`: phone / tablet UA.
 * - `desktop-low`: desktop with <= 4 logical cores (battery laptops, thin clients).
 * - `desktop`: everything else.
 * @typedef {'mobile' | 'desktop-low' | 'desktop'} DeviceClass
 */

/**
 * @typedef {{ isMobile: boolean, prefersLowPower: boolean, isSafari?: boolean }} PlatformProfile
 */

/**
 * WebGL2 context attributes passed to Filament's `Engine.create(canvas, options)`
 * (and to `canvas.getContext('webgl2', ...)` by the simple debug renderer).
 * `majorVersion` / `minorVersion` are Filament-specific; the rest are standard
 * `WebGLContextAttributes`.
 *
 * @typedef {object} WebGLContextOptions
 * @property {number} majorVersion
 * @property {number} minorVersion
 * @property {boolean} depth
 * @property {boolean} alpha
 * @property {boolean} antialias
 * @property {boolean} preserveDrawingBuffer
 * @property {boolean} failIfMajorPerformanceCaveat
 * @property {boolean} xrCompatible
 * @property {boolean} desynchronized
 * @property {WebGLPowerPreference} powerPreference
 */

/**
 * What the WebGPU boot probe asks the adapter for. `powerPreference` is
 * absent for `default`, which lets the browser choose (same as WebGL).
 * @typedef {{ powerPreference?: GPUPowerPreference }} WebGPUAdapterProfile
 */

/**
 * Filament View anti-aliasing — the only place MSAA vs TAA is chosen.
 * MSAA and TAA are mutually exclusive: stacking both doubles the cost for no
 * visible gain. Canvas-level `antialias` is always false (Filament resolves
 * its own targets).
 *
 * @typedef {object} AntiAliasingProfile
 * @property {{ enabled: boolean, sampleCount: number }} msaa
 * @property {{ enabled: boolean, filterWidth: number, feedback: number, jitterSpread: number }} taa
 */

/**
 * @typedef {object} ContextProfile
 * @property {QualityTier} quality
 * @property {DeviceClass} deviceClass
 * @property {WebGLContextOptions} webgl
 * @property {WebGPUAdapterProfile} webgpu
 * @property {AntiAliasingProfile} antiAliasing
 */

/** @type {readonly QualityTier[]} */
export const QUALITY_TIERS = ['low', 'medium', 'high', 'ultra']

/** @param {unknown} quality @returns {QualityTier} */
export function normalizeQualityTier(quality) {
    const tier = typeof quality === 'string' ? quality.toLowerCase() : ''
    return /** @type {QualityTier} */ (QUALITY_TIERS.includes(/** @type {QualityTier} */ (tier)) ? tier : 'medium')
}

/** @returns {boolean} */
function detectSafari() {
    if (typeof navigator === 'undefined') return false
    const ua = navigator.userAgent || ''
    return /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|Edg|OPR|Firefox|FxiOS/i.test(ua)
}

/**
 * Lightweight platform hints for context attribute selection.
 * @returns {PlatformProfile}
 */
export function detectPlatformProfile() {
    if (typeof navigator === 'undefined') {
        return { isMobile: false, prefersLowPower: false, isSafari: false }
    }
    const ua = navigator.userAgent || ''
    const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(ua)
    const cores = navigator.hardwareConcurrency || 8
    const prefersLowPower = isMobile || cores <= 4
    return { isMobile, prefersLowPower, isSafari: detectSafari() }
}

/**
 * @param {Partial<PlatformProfile>} [platform]
 * @returns {DeviceClass}
 */
export function resolveDeviceClass(platform = detectPlatformProfile()) {
    if (platform.isMobile) return 'mobile'
    if (platform.prefersLowPower) return 'desktop-low'
    return 'desktop'
}

/** @type {'msaa' | 'taa' | null} Dev/bench override (`?aa=msaa|taa`); null = per-tier default. */
let aaOverride = null

/**
 * Force MSAA or TAA for every tier — for `?aa=` and the perf sweep
 * (`scripts/bench-levels.mjs --sweep`). Anything else restores the tier default.
 * @param {unknown} mode
 * @returns {void}
 */
export function setAntiAliasingOverride(mode) {
    aaOverride = mode === 'msaa' || mode === 'taa' ? mode : null
}

/**
 * Per-tier anti-aliasing. `low` uses MSAA (cheap on tilers, no history
 * buffer); every other tier uses TAA.
 *
 * @param {unknown} quality
 * @returns {AntiAliasingProfile}
 */
export function getAntiAliasingProfile(quality) {
    const taaEnabled = aaOverride ? aaOverride === 'taa' : normalizeQualityTier(quality) !== 'low'
    return {
        msaa: { enabled: !taaEnabled, sampleCount: DEFAULT_MSAA_SAMPLE_COUNT },
        taa: { enabled: taaEnabled, filterWidth: 2.0, feedback: 0.85, jitterSpread: 0.75 },
    }
}

/**
 * @param {QualityTier} tier
 * @param {DeviceClass} deviceClass
 * @param {boolean} isSafari
 * @returns {WebGLContextOptions}
 */
function webglOptionsFor(tier, deviceClass, isSafari) {
    /** @type {WebGLContextOptions} */
    const options = {
        majorVersion: 2,
        minorVersion: 0,
        depth: true,
        alpha: false,
        antialias: false,
        preserveDrawingBuffer: false,
        failIfMajorPerformanceCaveat: false,
        xrCompatible: false,
        desynchronized: false,
        powerPreference: 'default',
    }

    if (deviceClass === 'mobile') {
        // Mobile: lowest-latency present path and the efficiency GPU, whatever
        // the tier — thermals, not peak clocks, decide sustained frame rate.
        // Safari (iOS) is the exception for `desynchronized`: WebKit's
        // low-latency canvas path has had presentation glitches, so it stays off.
        options.powerPreference = 'low-power'
        options.desynchronized = !isSafari
        return options
    }

    switch (tier) {
        case 'low':
            options.powerPreference = 'low-power'
            break
        case 'medium':
        case 'high':
            options.powerPreference = 'high-performance'
            // Lower input latency on desktop; skipped on Safari for compatibility.
            options.desynchronized = !isSafari
            break
        case 'ultra':
            // Ultra keeps the compositor-synchronised path: TAA history and
            // heavy post-FX are more stable without tearing.
            options.powerPreference = 'high-performance'
            break
    }
    return options
}

/**
 * WebGPU adapter power preference matching the WebGL context on the same page,
 * so Filament and the WebGPU device land on the same GPU. `default` maps to no
 * preference.
 *
 * @param {unknown} glPowerPreference `powerPreference` from the WebGL options.
 * @returns {GPUPowerPreference | undefined}
 */
export function toWebGPUPowerPreference(glPowerPreference) {
    if (glPowerPreference === 'low-power' || glPowerPreference === 'high-performance') {
        return glPowerPreference
    }
    return undefined
}

/**
 * Build the profile for a tier and platform. Pure: no URL or storage reads
 * (see `resolveContextProfile` in `rendering-defaults.js` for that).
 *
 * @param {{ quality?: unknown, platform?: Partial<PlatformProfile> }} [config]
 * @returns {ContextProfile}
 */
export function buildContextProfile(config = {}) {
    const detected = config.platform ? null : detectPlatformProfile()
    const platform = config.platform ?? /** @type {PlatformProfile} */ (detected)
    const quality = normalizeQualityTier(config.quality)
    const deviceClass = resolveDeviceClass(platform)
    const isSafari = platform.isSafari ?? detectSafari()
    const webgl = webglOptionsFor(quality, deviceClass, isSafari)
    const powerPreference = toWebGPUPowerPreference(webgl.powerPreference)
    return {
        quality,
        deviceClass,
        webgl,
        webgpu: powerPreference ? { powerPreference } : {},
        antiAliasing: getAntiAliasingProfile(quality),
    }
}

/**
 * Re-derive the WebGPU half after the WebGL options were changed (dev URL
 * overrides such as `?glPowerPreference=low-power` must move both APIs).
 *
 * @param {ContextProfile} profile
 * @param {Record<string, unknown>} webgl
 * @returns {ContextProfile}
 */
export function withWebGLOverrides(profile, webgl) {
    const merged = /** @type {WebGLContextOptions} */ ({ ...profile.webgl, ...webgl })
    const powerPreference = toWebGPUPowerPreference(merged.powerPreference)
    return { ...profile, webgl: merged, webgpu: powerPreference ? { powerPreference } : {} }
}
