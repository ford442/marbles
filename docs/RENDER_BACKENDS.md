# Render backends

The main pass renders through one `RenderBackend` interface
(`src/game/systems/render-pipeline.ts`). There are two implementations
(`src/rendering/render-backends.ts`):

| Backend | Selected by | Status |
|---|---|---|
| `FilamentWebGL2Backend` | default | Shipping. `Filament.Engine.create(canvas, profile.webgl)`. |
| `FilamentWebGPUBackend` | `?renderer=webgpu` | Gated. Not live in the vendored Filament web build (see below). |

`createRenderBackendEngine()` (called from `InitCore.init`) tries the requested
backend and falls back to WebGL2 with a recorded reason. WebGL2 failures still
propagate, and InitCore then drops to the simple debug renderer as before
([RENDERER_FALLBACK.md](RENDERER_FALLBACK.md)).

## WebGPU main pass: tracking upstream

Filament's web build (`public/filament.js`, 1.59.5 via `npm run vendor:filament`)
hardcodes `canvas.getContext("webgl2")` in `Engine.create` and exposes no
backend enum. Filament has a native WebGPU driver, but it is not in the
Emscripten build yet. `FilamentWebGPUBackend.unsupportedReason()` checks, in
order:

1. `navigator.gpu` exists;
2. the boot probe holds a live device (`getProbedDevice()`);
3. the Filament build exposes `Engine$Backend.WEBGPU`.

Today step 3 fails, so `?renderer=webgpu` boots WebGL2 with
`rendererFallbackReason` = `WebGPU renderer unavailable: this Filament web
build has no WebGPU backend (Engine$Backend.WEBGPU missing)`.

Once a Filament release ships a web WebGPU backend:

- Re-vendor it (`npm run vendor:filament`) and rebuild materials (`npm run build:materials`; WebGPU needs WGSL material variants).
- `createEngine` passes `{ backend: Engine$Backend.WEBGPU, device }`. The
  device comes from the boot probe, so the session still has **one**
  `GPUDevice`, shared by the main pass, particles and gpu-chores. That
  sharing is what lets particles and post-FX share depth with the main pass.
  If the real entry point differs, `FilamentWebGPUBackend.createEngine` is the only place to change.
- If a build accepts the option but binds WebGL2 anyway (`engine.getBackend()`
  disagrees), the engine is kept and reported as `api: 'webgl2'`.
- If creation throws after a `webgpu` context claimed the canvas, the canvas is
  replaced with a fresh clone before the WebGL2 retry, because a canvas
  that handed out one context type can never hand out the other.

## ContextProfile: one source for context creation

`src/rendering/context-profile.js` builds a `ContextProfile` keyed by quality
tier and device class (`mobile` / `desktop-low` / `desktop`):

```javascript
{
  quality, deviceClass,
  webgl: { powerPreference, desynchronized, antialias: false, alpha: false, ... },
  webgpu: { powerPreference },             // derived from webgl, never independent
  antiAliasing: { msaa: { enabled, sampleCount }, taa: { enabled, ... } },
}
```

- `resolveContextProfile()` (`rendering-defaults.js`) adds the persisted tier
  and the dev `?gl*` URL overrides, then re-derives the WebGPU half, so
  `?glPowerPreference=low-power` moves both APIs to the same GPU.
- Mobile: `desynchronized: true`, `powerPreference: 'low-power'` on every tier.
  iOS/macOS Safari keeps `desynchronized: false` because of WebKit
  low-latency canvas presentation issues.
- MSAA vs TAA is decided only in `getAntiAliasingProfile()`. `init/settings.ts`
  and `zone-setup/environment.ts` both apply it, so the two no longer drift.
- `getWebGLContextOptions`, `resolveWebGLContextOptions` and
  `toWebGPUPowerPreference` remain as wrappers for existing importers.

## Telemetry

| Where | What |
|---|---|
| `window.renderBackendInfo`, `game.renderBackendInfo` | `{ requested, active, api, fallbackReason, adapter, deviceClass, quality }` |
| `perfMonitor.collectMetrics()` | `renderBackend`, `renderBackendRequested`, `renderApi`, `renderDeviceClass`, `gpuAdapter`, `rendererFallbackReason`, `choresBackend`, `gpuCull*` |
| Perf overlay (`?perf`, F2) | `render:` / `chores:` / `gpu cull:` / `fallback:` lines |
| `autoQualityGovernor.getStatus()` | `renderBackend`, `renderApi`, `renderFallbackReason` (via `setRenderBackendInfo`) |

## GPU-driven marble culling

`GpuMarbleCuller` (`src/rendering/gpu-marble-culler.js`) batches marble
distance culling through gpu-chores: `batched_distance` (resident) →
`compact_f32 keep:'below'`. See [GPU_CHORES.md](GPU_CHORES.md) for flags and
hysteresis. Hidden marbles leave the Filament scene and skip transform sync and
LOD selection.

**Indirect draws are not wired yet.** WebGL2 has no indirect draw, and
Filament's JS API exposes none. The survivor list stays GPU-resident
(`culler.lastVisibleBuffer` + `stats.visible`), ready for a WebGPU main pass to
build `drawIndexedIndirect` args from. On WebGL2 it drives scene membership.

## Stress harness and acceptance

```text
/?renderer=webgpu&stressMarbles=500&perf&level=<id>
```

`?stressMarbles=N` (max 1000, bare flag = 500) spawns N ballast marbles in a
grid above the spawn (`MarbleRegistry.spawnStressMarbles`). They use the
simplified material tier, LOD2 mesh, no shadow casting, no CCD, and are allowed
to sleep. They are real `game.marbles` entries, so every per-marble system sees
the full count.

Acceptance (`?renderer=webgpu` boots a level on Chrome with WebGL2 fallback
intact; 500 marbles hold 60 fps on mid-tier hardware) has to be measured on
real hardware. Read `window.perfLevelSummary` (avg / p95 frame ms) together
with `window.renderBackendInfo` and `window.gpuMarbleCullStats`.
