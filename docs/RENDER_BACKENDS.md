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

## Perf bench and budget

Nothing else in CI guards milliseconds (`check:bundle` guards bytes), so every
shipped map has a frame-time baseline.

```bash
npm run build
npm run bench:levels                                   # all manifest maps, tiers low+high, SwiftShader -> bench/results.json
npm run bench:levels -- --maps slalom --tiers low,high,ultra --seconds 10
npm run bench:levels -- --check                        # fail if over scripts/perf-budget.json
npm run bench:levels -- --update                       # re-record the baseline (+ src/perf/tier-bench.json)
npm run bench:levels -- --gpu --repeat 5               # real GPU, local
```

**`?bench=<mapId>&seconds=N`** (`src/perf/bench-mode.ts`, lazy chunk, absent from
normal play) loads the level and drives the marble with the map's recorded
`solution`: the held keys and aim yaw are advanced by the physics steps each
frame actually covers, so the path does not depend on frame rate. The camera is
forced to `follow`. Maps without a solution (`sandbox`) hold forward on a slowly
turning aim. When the solution ends or the level is won, the level reloads and
the run continues (those frames are not sampled). Jumps, abilities and ranked
mode are not driven: the bench measures the world's cost along the solution path,
not a replay of it. First 60 frames are warm-up; it samples for `seconds`, and
keeps going (up to 4x) until it has `minFrames` (120) so a slow renderer still
yields a usable p95. Extras: `&tier=` is set via saved settings by the script,
`&aa=msaa|taa` (via `setAntiAliasingOverride`), `&gl*` context overrides,
`&trace=1` (keeps the per-frame series), `&stressParticles=N`.

It writes the shared perf-report JSON (`src/perf/perf-report.js`, schema
`marbles.perf-report/1`) to `window.benchResult`:

| Field | Meaning |
|---|---|
| `cpuMs`, `logicMs`, `physicsMs`, `syncMs`, `renderMs` | p50/p95/p99/max/mean of: whole-frame JS time; `updateGameState`; Rapier step; transform sync + Filament submit (physics included); `renderer.render()` |
| `frameIntervalMs` | wall time between frames (SwiftShader: mostly rasterising, not meaningful as a budget) |
| `gpuMs` | `EXT_disjoint_timer_query_webgl2` over `render()` + `engine.execute()`; `null` where the extension is missing (SwiftShader, Safari, Firefox) |
| `drawCalls` | GL draw calls per frame, counted by wrapping the WebGL2 draw entry points (`src/perf/gl-probe.ts`; Filament's JS API has no counter) |
| `counts`, `heapMB` | entities, particles, lights, bodies; `performance.memory` (Chromium) |

`PerfMonitor.getPerfReport()` emits the same schema from its rolling samples
(without the draw-call and GPU probes). **Settings > Graphics > "Copy perf report"**
puts it on the clipboard for bug reports.

### Budget

`scripts/perf-budget.json` holds, per map and tier, the baseline **p95 CPU frame
time** and **median draw calls**. A run fails when either grows more than 15 %
over baseline *and* by more than an absolute floor (0.5 ms, 4 draws). Draw calls
use the median because a lagging renderer occasionally flushes two frames at once
(64-82 draws against a steady ~30), so a p95 depends on how many spikes the run
caught. Numbers are only comparable within one `environment` (the file records
`swiftshader`; a `--gpu` run refuses `--check`). A map or tier without a baseline
is listed as new and does not fail unless `--strict`.

CI (`perf-bench` x4 shards, `perf-report`): each shard benches a quarter of the
maps, best of 3 runs per map x tier. `perf-report` merges them, enforces the
budget, writes the table to the job summary and a sticky PR comment (same-repo PRs),
and uploads `perf-results` containing a re-recorded `scripts/perf-budget.json` and
`src/perf/tier-bench.json`; commit those when a cost increase is intended.
`perf-guard` asserts the guard itself works: `full_course` with
`--stress-particles 70` must fail the check.

Measured noise matters when choosing the tolerance. On this repo's SwiftShader
setup, repeated single runs of the same map and tier moved p95 CPU by roughly
+/-10 %, with occasional outliers well beyond that (identical configurations in
the sweep below differed by up to 70 %), which is why CI takes the best of three
and the check has an absolute floor. If CI flags noise, raise `--repeat` before
raising `tolerance`.

`?stressParticles=N` keeps N extra pooled visual particles in a ring around the
marble and N `dust` particles in the simulation. On `full_course` (high, ~80
particles in view) `N=70` roughly doubles the count and moves median draw calls
62 -> 113, which fails the budget; the same run without it passes. (CPU p95 moved less than the noise, so the draw-call metric is what catches it.) Doubling
the counts of goal-area effects far from the camera does **not** move these
metrics (they are culled), so the budget only sees particles the camera sees.

### Governor first-launch seed

`src/perf/tier-bench.json` (written by `--update`) is the median p95 CPU per tier
over every baselined map. On a browser profile's first launch, once a level is
on screen, `AutoQualityGovernor` asks `seedStepFromBench()` (`src/perf/tier-seed.js`)
which downshift step the current tier needs on this device class, instead of
rendering the first 20+ frames at step 0. The table only has the reference rig's
numbers, so two **assumptions** translate them to a device (not measurements,
replace them when real-device data exists): `DEVICE_SLOWDOWN` (mobile x3,
desktop-low x1.6) and `STEP_SAVING` (each step sheds 10 % of CPU time); the JS
side may use 50 % of the frame target, and a seed never starts past step 3. It
runs once per profile (`marbles.governor.seeded`), only in `auto` mode, and does
nothing while `tier-bench.json` has no entry for the tier.

## ContextProfile choices: measured or not

`bench-levels.mjs --sweep` runs `slalom` and `full_course` (or `--maps`) through
each variant: `aa=msaa|taa`, `glDesynchronized=0|1`, `glPowerPreference=low-power|high-performance`
and `renderScale` 0.75 / 1.0 / 1.5. It prints a table (cpu p95, render p95, GPU p95
when available, draw calls).

**Result of the first sweep (SwiftShader, one run per cell): no defaults changed,
because the data cannot decide them.**

- `desynchronized` is a compositor present-path hint and `powerPreference` picks
  between physical GPUs. SwiftShader has one software device and no real
  compositor, so these are no-ops there by construction.
- Rasterisation runs on the CPU, so MSAA / TAA / `renderScale` costs show up as CPU
  time and are not representative of a mobile GPU's fill rate.
- Even where an effect could show, the run-to-run noise was larger than any
  difference: `baseline` and `scale=1.0` are the *same* configuration and gave
  p95 CPU 4.15 vs 7.2 ms on `full_course` / high (3.8 vs 3.8 on `slalom` / low).
  Single-run cells are not evidence.

So `desynchronized`, `powerPreference`, MSAA 4 vs TAA per tier and the
`render-resolution.ts` scale keep their current values (see "ContextProfile"
above). To decide them from data, run on real hardware, per device class:

```bash
npm run bench:levels -- --gpu --sweep --repeat 5 --tiers low,medium,high --maps slalom,full_course,quantum_core
```

Use `gpuMs` (present in Chromium on most desktop and Android GPUs), not CPU
time, for AA and render scale; change a default only when a variant wins on
`gpuMs` p95 *and* does not lose on `frameIntervalMs` p95 across at least
three maps and both a mobile and a desktop-low device. Record the table here with
the device, browser version and date.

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
