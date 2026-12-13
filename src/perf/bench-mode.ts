/**
 * `?bench=<mapId>&seconds=N` — a deterministic frame-time benchmark of one level.
 *
 * The level's recorded `solution` drives the marble through the real game loop
 * (held keys + aim yaw, advanced by the fixed physics steps each frame covers,
 * so the path does not depend on the machine's frame rate), the camera
 * follows, and every frame's CPU cost (logic / physics / sync / Filament
 * `render`), GL draw calls, GPU time (where the browser supports timer
 * queries), entity counts and JS heap are recorded. The result is the shared
 * perf-report JSON (`perf-report.js`) on `window.benchResult`; `window.benchDone`
 * flips when it is final, and `window.benchError` is set if the run could not
 * start.
 *
 * Optional: `&tier=low|medium|high|ultra` is applied by the caller through
 * saved settings (scripts/bench-levels.mjs); `&warmup=N` frames (default 60)
 * are discarded; `&stressParticles=N` keeps N extra particles alive in view; `&minFrames=N` (default 120) keeps collecting past `seconds` on slow renderers; `&aa=msaa|taa` forces anti-aliasing (see context-profile.js).
 *
 * Ranked runs, abilities and jump charges are not driven: this measures the
 * cost of the world along the solution path, not a replay of it.
 */
import { buildPerfReport, type PerfFrame } from './perf-report.js';
import { installGlProbe, type GlProbe } from './gl-probe.ts';
import { getMapDefinition } from '../levels/catalog.js';
import type { MapSolution } from '../types/map.ts';

/** Solution key name → the keyboard code `frame-input.ts` reads. */
const KEY_CODES: Readonly<Record<string, string>> = { forward: 'KeyW', back: 'KeyS', left: 'KeyA', right: 'KeyD' };
const MOVE_MODES = new Set(['follow', 'action', 'fpv', 'topdown', 'cinematic', 'side-scroller', 'drone']);
/** A map without a recorded solution is driven forward on a slowly turning aim: one full turn per this many 60 Hz steps. */
const SWEEP_STEPS_PER_TURN = 900;
const DEFAULT_SECONDS = 20;
const DEFAULT_WARMUP_FRAMES = 60;
/** A p95 over fewer frames than this is mostly noise: slow renderers keep collecting past `seconds`, up to 4× it. */
const DEFAULT_MIN_FRAMES = 120;
/** Entity counts are a tree walk over every list: sampled, not per frame. */
const COUNT_EVERY = 15;
const HEAP_EVERY = 30;

interface Handle { [key: string]: unknown }

export interface BenchHost {
    keys: Record<string, boolean | undefined>;
    aimYaw: number;
    cameraMode: string;
    currentLevel: string | null;
    levelComplete: boolean;
    physicsSubsteps?: number;
    isPaused: boolean;
    renderer?: { render(swapChain: unknown, view: unknown): void };
    engine?: { execute(): void };
    perfMonitor?: {
        currentFrame: { cpuMs?: number; physicsMs?: number; syncMs?: number; renderMs?: number };
        collectMetrics(): { renderablesProxy: number; activeParticles: number; lights: number; physicsBodiesProxy: number;
            renderApi: string; renderBackend: string; gpuAdapter: string; rendererFallbackReason: string };
    };
    settings?: { graphics?: { quality?: string; renderScale?: number } } | null;
    playerMarble?: { rigidBody: { translation(): { x: number; y: number; z: number } } } | null;
    effectPool?: {
        budget: { limits: Record<string, number> };
        spawnVisualParticle(config: Handle): unknown;
    } | null;
    visualParticles?: Array<{ isBenchStress?: boolean }>;
    particleSystem?: {
        activeParticles: unknown[];
        maxParticles: number;
        emitParticles(type: string, pos: { x: number; y: number; z: number }, count: number, params?: Handle): void;
    } | null;
    hideLevelSelection?(then: () => void): void;
    loadLevel(levelId: string, options?: Handle): Promise<unknown>;
    updateGameState(): void;
    renderAndSync(): void;
}

export interface BenchOptions {
    mapId: string; seconds: number; warmupFrames: number; minFrames: number;
    /** Keep this many extra visual particles alive around the marble (like `?stressMarbles=`): proves the budget notices a particle regression. */
    stressParticles: number;
}

/** `?bench=` options, or null when the page was not opened in bench mode. */
export function benchOptions(search: string = location.search): BenchOptions | null {
    const params = new URLSearchParams(search);
    const mapId = params.get('bench')?.trim();
    if (!mapId) return null;
    const seconds = Number(params.get('seconds'));
    const warmup = Number(params.get('warmup'));
    const minFrames = Number(params.get('minFrames'));
    const stress = Number(params.get('stressParticles'));
    return {
        mapId,
        seconds: Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_SECONDS,
        stressParticles: Number.isFinite(stress) && stress > 0 ? Math.min(150, Math.floor(stress)) : 0,
        minFrames: params.has('minFrames') && Number.isFinite(minFrames) && minFrames >= 0 ? Math.floor(minFrames) : DEFAULT_MIN_FRAMES,
        warmupFrames: params.has('warmup') && Number.isFinite(warmup) && warmup >= 0 ? Math.floor(warmup) : DEFAULT_WARMUP_FRAMES,
    };
}

/** Walks a solution's `{ frames, keys, yawDeg }` segments one 60 Hz step at a time. */
export class SolutionCursor {
    private index = 0;
    private into = 0;
    private readonly segments: ReadonlyArray<MapSolution['inputs'][number]>;
    /** Steps handed out so far; only the no-solution sweep reads it. */
    steps = 0;
    constructor(segments: ReadonlyArray<MapSolution['inputs'][number]>) { this.segments = segments; }

    get done(): boolean { return this.index >= this.segments.length; }
    get current(): MapSolution['inputs'][number] | null { return this.segments[this.index] ?? null; }

    advance(steps: number): void {
        this.steps += Math.max(0, Math.floor(steps));
        let left = Math.max(0, Math.floor(steps));
        while (left > 0 && !this.done) {
            const seg = this.segments[this.index]!;
            const room = seg.frames - this.into;
            if (left < room) { this.into += left; return; }
            left -= room;
            this.index += 1;
            this.into = 0;
        }
    }

    reset(): void { this.index = 0; this.into = 0; this.steps = 0; }
}

function applyInput(game: BenchHost, seg: MapSolution['inputs'][number] | null): void {
    for (const code of Object.values(KEY_CODES)) game.keys[code] = false;
    if (!seg) return;
    for (const key of seg.keys ?? []) {
        const code = KEY_CODES[key];
        if (code) game.keys[code] = true;
    }
    game.aimYaw = ((seg.yawDeg ?? 0) * Math.PI) / 180;
}

/** Top the world up to `target` bench-stress particles (pooled visuals in a ring around the marble, plus ParticleSystem dust). */
function topUpStressParticles(game: BenchHost, target: number): void {
    const pool = game.effectPool;
    const at = game.playerMarble?.rigidBody.translation();
    if (!pool || !at) return;
    // The simulated particle system (sparks, dust, impacts) gets the same head count, up to its tier cap.
    const ps = game.particleSystem;
    if (ps) {
        const missing = Math.min(target, ps.maxParticles) - ps.activeParticles.length;
        if (missing > 0) ps.emitParticles('dust', { x: at.x, y: at.y + 1, z: at.z }, missing, { lifetime: 1e3, size: 0.1 });
    }
    const alive = game.visualParticles?.reduce((n, p) => n + (p.isBenchStress ? 1 : 0), 0) ?? 0;
    for (let i = alive; i < target; i++) {
        const angle = (i / target) * Math.PI * 2;
        pool.spawnVisualParticle({
            isBenchStress: true,
            spawnTime: Date.now(),
            pos: { x: at.x + Math.cos(angle) * 3, y: at.y + 0.5 + (i % 5) * 0.3, z: at.z + Math.sin(angle) * 3 },
            vel: { x: 0, y: 0.2, z: 0 },
            duration: 3000,
            scale: 0.15,
            color: [1, 0.6, 0.2],
            roughness: 0.5,
        });
    }
}

function heapMB(): number | null {
    const memory = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
    return memory ? memory.usedJSHeapSize / (1024 * 1024) : null;
}

function startLevel(game: BenchHost, mapId: string, first: boolean): Promise<unknown> {
    const load = () => game.loadLevel(mapId, { startAtMs: Date.now() });
    if (!first || !game.hideLevelSelection) return load();
    return new Promise((resolve, reject) => game.hideLevelSelection!(() => { load().then(resolve, reject); }));
}

/** Run the benchmark on a booted game. Never rejects: failures land on `window.benchError`. */
export async function runBench(game: BenchHost, options: BenchOptions): Promise<void> {
    const { mapId, seconds, warmupFrames, minFrames, stressParticles } = options;
    try {
        const probe: GlProbe = installGlProbe();
        const map = getMapDefinition(mapId) as { solution?: MapSolution } | undefined;
        if (!map) throw new Error(`No map "${mapId}"`);
        const hasSolution = (map.solution?.inputs.length ?? 0) > 0;
        const cursor = new SolutionCursor(map.solution?.inputs ?? []);
        const sweepSegment = (): MapSolution['inputs'][number] =>
            ({ frames: 1, keys: ['forward'], yawDeg: (cursor.steps / SWEEP_STEPS_PER_TURN) * 360 });
        await startLevel(game, mapId, true);
        game.isPaused = false;
        if (stressParticles > 0 && game.effectPool) {
            // The per-tier visual-particle cap is part of what a regression would change; the stress run lifts it.
            const limits = game.effectPool.budget.limits;
            Object.defineProperty(game.effectPool.budget, 'limits', { get: () => ({ ...limits, visualParticle: 1e9 }) });
        }

        // GPU time spans Filament's render() (command recording) through engine.execute() (GL submission).
        const renderer = game.renderer;
        const engine = game.engine;
        if (renderer && engine && probe.gpuTimerSupported) {
            const render = renderer.render.bind(renderer);
            const execute = engine.execute.bind(engine);
            renderer.render = (swapChain, view) => { probe.beginGpu(); render(swapChain, view); };
            engine.execute = () => { execute(); probe.endGpu(); };
        }

        const frames: PerfFrame[] = [];
        let reloading = false;
        let warmup = warmupFrames;
        let lastStart = 0;
        let collectStart = 0;
        let counts: { entities: number; particles: number; lights: number; bodies: number } | null = null;
        let heapStart: number | null = null;
        let heapEnd = 0;
        let heapMax = 0;
        let reloads = 0;
        let resolveDone!: () => void;
        const done = new Promise<void>((resolve) => { resolveDone = resolve; });

        const updateGameState = game.updateGameState.bind(game);
        const renderAndSync = game.renderAndSync.bind(game);
        let logicMs = 0;
        game.updateGameState = () => {
            const t0 = performance.now();
            updateGameState();
            logicMs = performance.now() - t0;
        };
        game.renderAndSync = () => {
            const start = performance.now();
            if (!reloading) {
                if (!MOVE_MODES.has(game.cameraMode)) game.cameraMode = 'follow';
                applyInput(game, hasSolution ? cursor.current : sweepSegment());
            }
            if (stressParticles > 0 && !reloading) topUpStressParticles(game, stressParticles);
            renderAndSync();
            const end = performance.now();
            const draws = probe.takeDrawCalls();
            const gpuMs = probe.pollGpuMs();
            if (reloading) return;

            // The solution ends (or the level is won) before the clock does: start over.
            cursor.advance(game.physicsSubsteps ?? 1);
            if ((hasSolution && cursor.done) || game.levelComplete) {
                reloading = true;
                reloads += 1;
                void startLevel(game, mapId, false).then(() => { cursor.reset(); reloading = false; lastStart = 0; });
                return;
            }

            const interval = lastStart ? start - lastStart : 0;
            lastStart = start;
            if (warmup > 0) { warmup -= 1; return; }
            if (!collectStart) { collectStart = start; heapStart = heapMB(); }
            const pm = game.perfMonitor?.currentFrame;
            const index = frames.length;
            frames.push({
                frameMs: interval,
                cpuMs: end - start + logicMs,
                logicMs,
                physicsMs: pm?.physicsMs ?? 0,
                syncMs: pm?.syncMs ?? 0,
                renderMs: pm?.renderMs ?? 0,
                gpuMs,
                drawCalls: draws,
            });
            if (index % COUNT_EVERY === 0 && game.perfMonitor) {
                const m = game.perfMonitor.collectMetrics();
                counts = { entities: m.renderablesProxy, particles: m.activeParticles, lights: m.lights, bodies: m.physicsBodiesProxy };
            }
            if (index % HEAP_EVERY === 0) {
                const h = heapMB();
                if (h !== null) { heapEnd = h; heapMax = Math.max(heapMax, h); }
            }
            const elapsed = end - collectStart;
            if ((elapsed >= seconds * 1000 && frames.length >= minFrames) || elapsed >= seconds * 4000) resolveDone();
        };

        await done;
        game.updateGameState = updateGameState;
        game.renderAndSync = renderAndSync;

        const m = game.perfMonitor?.collectMetrics();
        const graphics = game.settings?.graphics;
        const cpuFrames = frames.filter(f => f.frameMs > 0);
        const report = buildPerfReport(cpuFrames.length ? cpuFrames : frames, {
            levelId: mapId,
            tier: String(graphics?.quality ?? 'unknown'),
            deviceClass: window.renderBackendInfo?.deviceClass ?? 'unknown',
            renderApi: m?.renderApi ?? 'unknown',
            renderBackend: m?.renderBackend ?? 'unknown',
            gpuAdapter: m?.gpuAdapter ?? 'unknown',
            fallbackReason: m?.rendererFallbackReason ?? '',
            userAgent: navigator.userAgent,
            durationSec: (performance.now() - collectStart) / 1000,
            counts,
            heapMB: heapStart === null ? null : { start: heapStart, end: heapEnd, max: heapMax },
            settings: {
                renderScale: graphics?.renderScale ?? null,
                gpuTimer: probe.gpuTimerSupported,
                aa: new URLSearchParams(location.search).get('aa') ?? 'tier',
                glParams: Object.fromEntries([...new URLSearchParams(location.search)].filter(([k]) => k.startsWith('gl'))),
            },
            driver: { kind: hasSolution ? 'solution' : 'sweep', warmupFrames, minFrames, stressParticles, restarts: reloads },
        });
        // `&trace=1` keeps the raw per-frame series (debugging a noisy metric).
        window.benchResult = new URLSearchParams(location.search).has('trace') ? { ...report, trace: cpuFrames } : report;
    } catch (e) {
        window.benchError = (e instanceof Error && e.message) || String(e);
        console.error('[BENCH]', e);
    } finally {
        window.benchDone = true;
    }
}
