import { GameLoopSyncMethods, type GameLoopSyncMethodsHost } from '../../game-loop/sync.ts';
import type { ContextProfile } from '../../rendering/context-profile.js';
import type { FilamentHandle, FilamentModule } from '../../types/filament.ts';

/**
 * Which Filament driver renders the main pass. `filament-webgl2` is the
 * shipping path; `filament-webgpu` is gated behind `?renderer=webgpu` and only
 * becomes live once the vendored Filament web build exposes a WebGPU backend
 * (see `docs/RENDER_BACKENDS.md`).
 */
export type RenderBackendKind = 'filament-webgl2' | 'filament-webgpu';

/** The graphics API the main pass actually ended up on. */
export type RenderApi = 'webgl2' | 'webgpu';

/** What a backend's engine creation produced. */
export interface RenderBackendEngine {
    engine: FilamentHandle;
    /** The API Filament really bound (a build may ignore a WebGPU request). */
    api: RenderApi;
}

/**
 * One main-pass renderer. Implementations live in `rendering/render-backends.ts`;
 * `createRenderBackendEngine` picks one and falls back to WebGL2.
 */
export interface RenderBackend {
    readonly kind: RenderBackendKind;
    readonly api: RenderApi;
    /** `''` when this backend can run here, otherwise why it cannot. */
    unsupportedReason(Filament: FilamentModule): string;
    /** Create the Filament engine on `canvas` with the session's context profile. */
    createEngine(Filament: FilamentModule, canvas: HTMLCanvasElement, profile: ContextProfile): RenderBackendEngine;
}

/** Telemetry snapshot (`window.renderBackendInfo`, perf monitor, quality governor). */
export interface RenderBackendInfo {
    requested: RenderBackendKind;
    active: RenderBackendKind;
    api: RenderApi;
    /** `''` when the requested backend is the active one. */
    fallbackReason: string;
    adapter: { vendor: string; architecture: string; device: string; description: string } | null;
    deviceClass: ContextProfile['deviceClass'];
    quality: ContextProfile['quality'];
}

/** Game surface the render pipeline drives each frame (the remaining game-loop mixins). */
export interface RenderPipelineFrameHost {
    perfMonitor?: { beginFrame(): void; recordCoreWork(stats: Record<string, number>): void } | null;
    _lastRenderTick?: number;
    _lastHudStyleUpdate?: number;
    tickFrameInput(now: number, shouldUpdateHUD: boolean, frameDeltaSec: number, ...tuning: number[]): void;
    updateCamera(now: number, shouldUpdateHUD: boolean, frameDeltaSec: number, ...tuning: number[]): void;
    tickSceneDynamics(now: number): { culledPowerUps: unknown; culledCollectibles: unknown };
    tickActiveProjectiles(now: number): void;
    finalizeFrame(
        now: number,
        culledPowerUps: unknown,
        culledCollectibles: unknown,
        shouldUpdateHUD: boolean,
    ): void;
}

/** The frame drivers plus what the transform sync / Filament draw (`GameLoopSyncMethods`) reads. */
export type RenderPipelineHost = RenderPipelineFrameHost & GameLoopSyncMethodsHost;

/** The part of `PhysicsWorld` the pipeline forwards to. */
export interface StaticBatchFlusher {
    flushStaticBatches(...args: unknown[]): unknown;
}

/**
 * Main-thread render orchestration. Filament and the optional simple-WebGL
 * backend stay behind the game runtime, while this class owns frame ordering.
 */
export class RenderPipeline {
    game: RenderPipelineHost;
    physicsWorld: StaticBatchFlusher | undefined;
    /** Physics step + transform sync + Filament draw (`game-loop/sync.ts`). */
    sync: GameLoopSyncMethods;

    constructor(game: RenderPipelineHost, { physicsWorld }: { physicsWorld?: StaticBatchFlusher } = {}) {
        this.game = game;
        this.physicsWorld = physicsWorld;
        this.sync = new GameLoopSyncMethods(game);
    }

    renderAndSync(): void {
        const g = this.game;
        const now = Date.now();
        g.perfMonitor?.beginFrame();
        const frameDeltaSec = g._lastRenderTick ? (now - g._lastRenderTick) / 1000 : 1 / 60;
        g._lastRenderTick = now;
        const shouldUpdateHUD = (now - (g._lastHudStyleUpdate || 0)) >= 100;
        if (shouldUpdateHUD) g._lastHudStyleUpdate = now;

        g.tickFrameInput(now, shouldUpdateHUD, frameDeltaSec, 0.02, 0.5);
        g.updateCamera(now, shouldUpdateHUD, frameDeltaSec, 0.25, 0.001);
        const { culledPowerUps, culledCollectibles } = g.tickSceneDynamics(now);
        g.tickActiveProjectiles(now);
        g.finalizeFrame(now, culledPowerUps, culledCollectibles, shouldUpdateHUD);
        this.syncTransformsAndRender(now);
    }

    syncTransformsAndRender(now: number): unknown {
        return this.sync.syncTransformsAndRender(now);
    }

    flushStaticBatches(...args: unknown[]): unknown {
        return this.physicsWorld!.flushStaticBatches(...args);
    }
}
