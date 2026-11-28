/**
 * Main-pass render backends behind the `RenderBackend` interface
 * (`game/systems/render-pipeline.ts`).
 *
 * - `FilamentWebGL2Backend` — the shipping path. Filament's web build creates
 *   its own `webgl2` context from the profile's WebGL attributes.
 * - `FilamentWebGPUBackend` — gated behind `?renderer=webgpu`. Filament's web
 *   build (vendored 1.59.5) has no WebGPU driver yet, so today this backend
 *   always reports why it cannot run and `createRenderBackendEngine` boots
 *   WebGL2 instead, recording the reason. When upstream ships one, it will be
 *   exposed as `Filament.Engine$Backend.WEBGPU`; the backend then hands the
 *   boot probe's device to Filament so the session still has exactly one
 *   `GPUDevice` (particles + gpu-chores + main pass share depth and memory).
 *
 * No DOM access at import time, so the selection logic is testable in Node.
 */

import type { ContextProfile } from './context-profile.js';
import type {
    RenderApi,
    RenderBackend,
    RenderBackendEngine,
    RenderBackendInfo,
    RenderBackendKind,
} from '../game/systems/render-pipeline.ts';
import type { FilamentModule } from '../types/filament.ts';

/** URL value that requests the WebGPU main pass. */
export const WEBGPU_RENDERER_PARAM = 'webgpu';

/** The `Engine$Backend` enum member a WebGPU-capable Filament web build exposes. */
function filamentWebGPUEnum(Filament: FilamentModule): unknown {
    return Filament?.['Engine$Backend']?.WEBGPU;
}

/** The backend enum value of a live engine, when the build exposes `getBackend()`. */
function engineBackend(engine: { getBackend?: () => unknown } | null | undefined): unknown {
    try {
        return typeof engine?.getBackend === 'function' ? engine.getBackend() : undefined;
    } catch {
        return undefined;
    }
}

export class FilamentWebGL2Backend implements RenderBackend {
    readonly kind = 'filament-webgl2' as const;
    readonly api = 'webgl2' as const;

    unsupportedReason(Filament: FilamentModule): string {
        return typeof Filament?.Engine?.create === 'function' ? '' : 'Filament is not loaded';
    }

    createEngine(Filament: FilamentModule, canvas: HTMLCanvasElement, profile: ContextProfile): RenderBackendEngine {
        return { engine: Filament.Engine.create(canvas, profile.webgl), api: 'webgl2' };
    }
}

export interface WebGPUBackendDeps {
    /** The boot probe's device (`getProbedDevice`); null when the probe failed or the device was lost. */
    getDevice(): GPUDevice | null;
    /** Whether `navigator.gpu` exists (injected for tests). */
    hasNavigatorGpu?(): boolean;
}

export class FilamentWebGPUBackend implements RenderBackend {
    readonly kind = 'filament-webgpu' as const;
    readonly api = 'webgpu' as const;
    declare deps: WebGPUBackendDeps;

    constructor(deps: WebGPUBackendDeps) {
        this.deps = deps;
    }

    unsupportedReason(Filament: FilamentModule): string {
        const hasGpu = this.deps.hasNavigatorGpu
            ? this.deps.hasNavigatorGpu()
            : typeof navigator !== 'undefined' && Boolean(navigator.gpu);
        if (!hasGpu) return 'navigator.gpu is unavailable in this browser';
        if (!this.deps.getDevice()) return 'the WebGPU boot probe has no live device';
        if (filamentWebGPUEnum(Filament) === undefined) {
            return 'this Filament web build has no WebGPU backend (Engine$Backend.WEBGPU missing)';
        }
        return '';
    }

    createEngine(Filament: FilamentModule, canvas: HTMLCanvasElement, profile: ContextProfile): RenderBackendEngine {
        const backend = filamentWebGPUEnum(Filament);
        const device = this.deps.getDevice();
        const engine = Filament.Engine.create(canvas, {
            ...profile.webgl,
            ...profile.webgpu,
            backend,
            // Reuse the boot probe's device: one GPUDevice per session.
            device,
        });
        // A build that accepts the option but silently binds WebGL2 still gave
        // us a working engine; report the API it really used.
        const bound = engineBackend(engine);
        const api: RenderApi = bound === undefined || bound === backend ? 'webgpu' : 'webgl2';
        return { engine, api };
    }
}

/**
 * The backend `?renderer=` asks for. Only `webgpu` selects the WebGPU main
 * pass; every other value (including none) is WebGL2. The simple debug
 * renderer's values are handled before this by `getRequestedRendererMode`.
 */
export function requestedRenderBackend(search: string): RenderBackendKind {
    const params = new URLSearchParams(search);
    return (params.get('renderer') || '').toLowerCase() === WEBGPU_RENDERER_PARAM
        ? 'filament-webgpu'
        : 'filament-webgl2';
}

export interface CreateRenderBackendEngineOptions {
    Filament: FilamentModule;
    canvas: HTMLCanvasElement;
    profile: ContextProfile;
    requested: RenderBackendKind;
    webgpu: WebGPUBackendDeps;
    /**
     * A canvas that already handed out a `webgpu` context can never give a
     * `webgl2` one. When a WebGPU attempt throws after claiming the canvas,
     * this swaps in a fresh canvas for the WebGL2 retry and returns it.
     */
    replaceCanvas?(canvas: HTMLCanvasElement): HTMLCanvasElement;
    adapter?: RenderBackendInfo['adapter'];
}

export interface CreatedRenderBackend {
    backend: RenderBackend;
    engine: RenderBackendEngine['engine'];
    canvas: HTMLCanvasElement;
    info: RenderBackendInfo;
}

function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/**
 * Create the Filament engine on the requested backend, falling back to WebGL2
 * with a recorded reason. WebGL2 failures propagate (the caller then drops to
 * the simple debug renderer, as before).
 */
export function createRenderBackendEngine(options: CreateRenderBackendEngineOptions): CreatedRenderBackend {
    const { Filament, profile, requested } = options;
    let canvas = options.canvas;
    const webgl2 = new FilamentWebGL2Backend();
    let fallbackReason = '';

    const info = (api: RenderApi): RenderBackendInfo => ({
        requested,
        active: api === 'webgpu' ? 'filament-webgpu' : 'filament-webgl2',
        api,
        fallbackReason,
        adapter: options.adapter ?? null,
        deviceClass: profile.deviceClass,
        quality: profile.quality,
    });

    if (requested === 'filament-webgpu') {
        const webgpu = new FilamentWebGPUBackend(options.webgpu);
        const reason = webgpu.unsupportedReason(Filament);
        if (!reason) {
            try {
                const created = webgpu.createEngine(Filament, canvas, profile);
                if (created.api !== 'webgpu') {
                    fallbackReason = 'Filament accepted the WebGPU request but bound WebGL2';
                }
                return { backend: created.api === 'webgpu' ? webgpu : webgl2, engine: created.engine, canvas, info: info(created.api) };
            } catch (err) {
                fallbackReason = `WebGPU engine creation failed: ${errorMessage(err)}`;
                if (options.replaceCanvas) canvas = options.replaceCanvas(canvas);
            }
        } else {
            fallbackReason = `WebGPU renderer unavailable: ${reason}`;
        }
    }

    const created = webgl2.createEngine(Filament, canvas, profile);
    return { backend: webgl2, engine: created.engine, canvas, info: info(created.api) };
}
