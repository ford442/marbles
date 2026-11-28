// @ts-check
export const DEFAULT_SSAO_INTENSITY = 1.0

import { resolveMobileInitQuality } from './platform/mobile-presets.js'
import {
    buildContextProfile,
    detectPlatformProfile,
    getAntiAliasingProfile,
    withWebGLOverrides,
} from './rendering/context-profile.js'

// Context creation lives in `rendering/context-profile.js`; these re-exports
// keep the existing importers working.
export {
    DEFAULT_MSAA_SAMPLE_COUNT,
    buildContextProfile,
    detectPlatformProfile,
    getAntiAliasingProfile,
    resolveDeviceClass,
    toWebGPUPowerPreference,
} from './rendering/context-profile.js'

/** Default graphics quality when settings are not yet loaded at engine init. */
export const DEFAULT_GRAPHICS_QUALITY = 'medium'

/** @typedef {import('./rendering/context-profile.js').PlatformProfile} PlatformProfile */
/** @typedef {import('./rendering/context-profile.js').WebGLContextOptions} WebGLContextOptions */
/** @typedef {import('./rendering/context-profile.js').ContextProfile} ContextProfile */

/**
 * Feature flags for the post-processing pipeline at one quality tier.
 * @typedef {object} PostFxQualityFlags
 * @property {boolean} taaEnabled
 * @property {boolean} heavyFxEnabled
 * @property {boolean} motionBlurEnabled
 * @property {boolean} ssrEnabled
 * @property {boolean} vignetteEnabled
 * @property {boolean} dofEnabled
 */

/**
 * Filament `View.setShadowOptions` fields (hints only on high / ultra).
 * @typedef {object} ShadowOptions
 * @property {number} mapSize
 * @property {number} cascades
 * @property {number} constantBias
 * @property {number} normalBias
 * @property {boolean} stable
 * @property {boolean} screenSpaceContactShadows
 * @property {number} [shadowNearHint]
 * @property {number} [shadowFarHint]
 * @property {number} [polygonOffsetConstant]
 * @property {number} [polygonOffsetSlope]
 * @property {number} [stepCount]
 */

/**
 * Filament `View.setVsmShadowOptions` fields.
 * @typedef {object} VsmShadowOptions
 * @property {number} anisotropy
 * @property {boolean} mipmapping
 * @property {number} msaaSamples
 * @property {boolean} highPrecision
 * @property {number} minVarianceScale
 * @property {number} lightBleedReduction
 */

/**
 * Filament `View.setSoftShadowOptions` fields.
 * @typedef {object} SoftShadowOptions
 * @property {number} penumbraScale
 * @property {number} penumbraRatioScale
 */

/**
 * @typedef {object} ShadowQualityConfig
 * @property {ShadowOptions} shadowOptions
 * @property {VsmShadowOptions | null} vsmOptions
 * @property {SoftShadowOptions | null} softOptions
 */

/**
 * Read persisted graphics quality from localStorage (mirrors init/settings.js key).
 * Used before `loadSettings()` runs so WebGL context matches saved tier.
 * @param {string} [fallback]
 * @returns {string}
 */
export function resolveGraphicsQualityForInit(fallback = DEFAULT_GRAPHICS_QUALITY) {
    if (typeof localStorage === 'undefined') {
        return detectPlatformProfile().isMobile ? resolveMobileInitQuality() : fallback
    }
    try {
        const saved = localStorage.getItem('marbles3d_settings')
        if (!saved) {
            return detectPlatformProfile().isMobile ? resolveMobileInitQuality() : fallback
        }
        const parsed = /** @type {{ graphics?: { quality?: string } } | null} */ (JSON.parse(saved))
        return parsed?.graphics?.quality || fallback
    } catch {
        return fallback
    }
}

/**
 * WebGL2 context attributes for Filament `Engine.create(canvas, options)` —
 * the `webgl` half of the tier's `ContextProfile`.
 *
 * Canvas `antialias` stays false — anti-aliasing is handled at the Filament View
 * via MSAA (when TAA is off) or TAA. Enabling browser MSAA here would double the cost.
 *
 * @param {string} [quality='medium']
 * @param {Partial<PlatformProfile>} [platform]
 * @returns {WebGLContextOptions}
 */
export function getWebGLContextOptions(quality = DEFAULT_GRAPHICS_QUALITY, platform = detectPlatformProfile()) {
    return buildContextProfile({ quality, platform }).webgl
}

/**
 * Context options for the simple WebGL2 debug renderer (`?renderer=simple`).
 * Same tier matrix as Filament; keeps `preserveDrawingBuffer` for readback/screenshots.
 * @param {string} [quality]
 * @returns {WebGLContextOptions}
 */
export function getSimpleDebugWebGLContextOptions(quality = DEFAULT_GRAPHICS_QUALITY) {
    return {
        ...getWebGLContextOptions(quality),
        preserveDrawingBuffer: true,
    }
}

/** URL param → context option it overrides. */
const DEV_GL_PARAM_MAP = {
    glPowerPreference: 'powerPreference',
    glAlpha: 'alpha',
    glDesynchronized: 'desynchronized',
    glPreserveDrawingBuffer: 'preserveDrawingBuffer',
    glFailIfMajorPerformanceCaveat: 'failIfMajorPerformanceCaveat',
    glAntialias: 'antialias',
    glXrCompatible: 'xrCompatible',
}

/**
 * @param {string | null} value
 * @returns {boolean | undefined}
 */
function parseDevBool(value) {
    if (value === '1' || value === 'true') return true
    if (value === '0' || value === 'false') return false
    return undefined
}

/**
 * Merge dev-only URL overrides into context options (`?glDesynchronized=0`, etc.).
 * @param {Record<string, unknown>} baseOptions
 * @returns {Record<string, unknown>}
 */
export function applyDevWebGLContextOverrides(baseOptions) {
    if (typeof window === 'undefined') return baseOptions
    const params = new URLSearchParams(window.location.search)
    const merged = { ...baseOptions }

    for (const [param, key] of Object.entries(DEV_GL_PARAM_MAP)) {
        if (!params.has(param)) continue
        const raw = params.get(param)
        if (key === 'powerPreference') {
            if (raw === 'low-power' || raw === 'high-performance' || raw === 'default') {
                merged[key] = raw
            }
            continue
        }
        const parsed = parseDevBool(raw)
        if (parsed !== undefined) merged[key] = parsed
    }

    return merged
}

/**
 * Quality-aware WebGL2 options with optional dev URL overrides.
 * @param {{ quality?: string, forSimpleDebug?: boolean }} [config]
 * @returns {Record<string, unknown>}
 */
export function resolveWebGLContextOptions(config = {}) {
    const quality = config.quality ?? resolveGraphicsQualityForInit()
    const base = config.forSimpleDebug
        ? getSimpleDebugWebGLContextOptions(quality)
        : getWebGLContextOptions(quality)
    return applyDevWebGLContextOverrides(base)
}

/**
 * The session's `ContextProfile`: persisted quality tier (or `config.quality`),
 * detected device class, and dev URL overrides applied to the WebGL half — with
 * the WebGPU adapter preference re-derived from the overridden WebGL options,
 * so `?glPowerPreference=low-power` moves both APIs to the same GPU.
 *
 * @param {{ quality?: string, platform?: Partial<PlatformProfile>, forSimpleDebug?: boolean }} [config]
 * @returns {ContextProfile}
 */
export function resolveContextProfile(config = {}) {
    const quality = config.quality ?? resolveGraphicsQualityForInit()
    const profile = buildContextProfile(config.platform ? { quality, platform: config.platform } : { quality })
    const webgl = config.forSimpleDebug ? { ...profile.webgl, preserveDrawingBuffer: true } : profile.webgl
    return withWebGLOverrides(profile, applyDevWebGLContextOverrides(webgl))
}

/**
 * @param {string} [quality]
 * @returns {PostFxQualityFlags}
 */
export function getPostFxQualityFlags(quality = 'medium') {
    const taaEnabled = getAntiAliasingProfile(quality).taa.enabled
    const heavyFxEnabled = quality === 'high' || quality === 'ultra'
    const vignetteEnabled = heavyFxEnabled
    const dofEnabled = true // DoF is gated per camera-mode inside getDofConfig()

    return {
        taaEnabled,
        heavyFxEnabled,
        motionBlurEnabled: heavyFxEnabled,
        ssrEnabled: heavyFxEnabled,
        vignetteEnabled,
        dofEnabled,
    }
}

// Re-export quality-specific helpers from the dedicated presets module so that
// existing importers can continue to pull everything from rendering-defaults.js.
export { getBloomQualityConfig, getSsaoQualityConfig, getVignetteConfig, getColorGradingConfig, getDofConfig, getFogQualityConfig, getEnvironmentFogPreset, getGlassQualityConfig } from './rendering/post-fx-presets.js'

/**
 * Returns shadow configuration objects keyed by quality tier.
 * All three objects (shadowOptions, vsmOptions, softOptions) are returned;
 * vsmOptions and softOptions may be null for lower quality tiers.
 *
 * @param {string} [quality] - 'low' | 'medium' | 'high' | 'ultra'
 * @returns {ShadowQualityConfig}
 */
export function getShadowQualityConfig(quality = 'medium') {
    switch (quality) {
        case 'ultra':
            return {
                shadowOptions: {
                    mapSize: 4096,
                    cascades: 2,
                    constantBias: 0.0003,
                    normalBias: 1.0,
                    shadowNearHint: 0.1,
                    shadowFarHint: 200.0,
                    stable: true,
                    polygonOffsetConstant: 0.1,
                    polygonOffsetSlope: 0.8,
                    screenSpaceContactShadows: true,
                    stepCount: 16,
                },
                vsmOptions: {
                    anisotropy: 1,
                    mipmapping: true,
                    msaaSamples: 4,
                    highPrecision: true,
                    minVarianceScale: 0.5,
                    lightBleedReduction: 0.2,
                },
                softOptions: {
                    penumbraScale: 2.0,
                    penumbraRatioScale: 0.5,
                },
            }
        case 'high':
            return {
                shadowOptions: {
                    mapSize: 2048,
                    cascades: 2,
                    constantBias: 0.0005,
                    normalBias: 1.5,
                    shadowNearHint: 0.1,
                    shadowFarHint: 200.0,
                    stable: true,
                    polygonOffsetConstant: 0.2,
                    polygonOffsetSlope: 1.0,
                    screenSpaceContactShadows: true,
                    stepCount: 16,
                },
                vsmOptions: {
                    anisotropy: 1,
                    mipmapping: true,
                    msaaSamples: 2,
                    highPrecision: false,
                    minVarianceScale: 0.5,
                    lightBleedReduction: 0.2,
                },
                softOptions: null,
            }
        case 'medium':
            return {
                shadowOptions: {
                    mapSize: 1024,
                    cascades: 1,
                    constantBias: 0.001,
                    normalBias: 2.0,
                    stable: true,
                    screenSpaceContactShadows: false,
                },
                vsmOptions: null,
                softOptions: null,
            }
        case 'low':
        default:
            return {
                shadowOptions: {
                    mapSize: 512,
                    cascades: 1,
                    constantBias: 0.002,
                    normalBias: 2.5,
                    stable: false,
                    screenSpaceContactShadows: false,
                },
                vsmOptions: null,
                softOptions: null,
            }
    }
}
