# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**Marbles 3D** is a browser-based 3D marble roller game using Google Filament for rendering and Rapier3D-Compat for physics simulation. The game features multiple themed zones/levels, various marble types, interactive HUD systems, and ability-based gameplay mechanics.

## Quick Start

### Build & Development
```bash
npm ci                   # Install dependencies exactly as locked
npm run doctor           # Check node_modules vs lockfile, Node, emsdk pin, WASM + Filament artifacts
npm run dev              # Start Vite dev server (http://localhost:5173)
npm run build            # Build for production
npm run preview          # Preview production build
npm run build:wasm       # (optional) Compile the C++ WASM modules (marble_physics + author-time mesh_tools)
npm run level:gen -- --seed 42 --difficulty 3   # Generate a seeded, autopilot-validated v2 map into generated/
npm run build:materials  # Recompile Filament materials with the pinned matc (downloads it on first use)
```

`predev` and `pretypecheck` run `scripts/doctor.mjs --deps`, so a stale `node_modules` fails with an actionable `npm ci` hint instead of a missing-module error.

The dev server runs on port 5173 with CORS headers pre-configured for WebGL and SharedArrayBuffer.

### Entry Point
`src/main.js` - Initializes the MarblesGame class and orchestrates all game systems.

## Architecture

### Core Game Class (main.js)
The `MarblesGame` class is the central hub that manages:
- Canvas and Filament rendering engine
- Physics world (Rapier3D)
- Game state (marbles, platforms, collectibles, etc.)
- HUD and input systems
- Game loop execution

Phase B subsystems (`PhysicsWorld`, `InputSystem`, `MarbleRegistry`, `AbilitySystem`, `RenderPipeline`, `HudController`, `LevelLoader`) are composed classes that `main.js` delegates to. Every other feature area is a list of slice classes (`*_SLICES` in each directory's `index.ts`, composed by `game/systems/slice-composition.ts`); there are no mixins and `method-installer.js` is gone. The whole game object is typed as `MarblesGameHost` (`src/types/marbles-game-host.ts`). See `docs/architecture/README.md`.

### Game Systems (composed slices)

**Physics & Rendering**
- `game/systems/physics-world.ts` - Creates rigid bodies, colliders, and entities (`PhysicsWorld`); `game/systems/physics-backend.ts` selects main-thread vs worker Rapier
- `game-loop/sync.ts` - Synchronizes physics state with Filament entities (driven by `RenderPipeline`)
- `game/systems/render-pipeline.ts` - Frame ordering and Filament draw (`RenderPipeline`)

**Game Logic**
- `game-logic/` - Core gameplay systems (win conditions, checkpoints, collectibles)
- `game-loop/` - Main game loop orchestration
- `abilities/` + `game/systems/ability-system.ts` - Special abilities (bombs, missiles, black holes, holo platforms)

**Input & UI**
- `game/systems/input-system.ts` - Marble movement and camera control (`InputSystem`)
- `hud-manager.ts` + `game/systems/hud-controller.ts` - HUD rendering and state display (`HUDManager` is typed against a narrow `HudHost`)
- `game/systems/marble-registry.js` - Marble spawning and lifecycle (`MarbleRegistry`)

**GPU Chores** (`src/gpu-chores/`)
- Reusable, app-agnostic GPU jobs: `reduce_f32`, `compact_f32`, `batched_distance`
- Single entry point: `runJob({ op, prefer: 'auto' })`; backends are WebGPU → WASM/JS
- Adopts the particle backend's device — it never calls `requestDevice()` itself
- Kill switch `?no_gpu_compute`; breadcrumbs on `window.gpuChoresBreadcrumbs`
- Domain compute (particle integrate, noise, marble physics) stays outside this module
- See `docs/GPU_CHORES.md`

**Deterministic sim** (`src/sim/`)
- One implementation of movement, the ground jump, spawn, respawn, checkpoints and goals: `createSim({ rapier, level, env, players })`, `sim.step(commands)` → events, `sim.hash()`, `sim.snapshot()` / `restore()`
- The live game (`game.sim`, `game/systems/live-sim.ts`), ranked runs, the verifier, the level harness and the editor autopilot all step it; the player's input is one `SimCommand` per fixed step from `game.playerCommands`; `checkGameLogic` only presents the events
- No DOM / Filament / wall clock / `Math.random` / engine-dependent `Math`: `tsconfig.sim.json` (part of `npm run typecheck`) and the ESLint `src/sim/**` override enforce it. Level behaviours and abilities move in later phases. See `docs/architecture/sim.md`

**Ranked runs, ghosts & workshop** (`src/game/ranked/`, `server/`, `backend/storage/`)
- A ranked run (`?ranked=1` or Settings → Cloud) steps a second world built by `buildRunWorld` — the same function `server/ghost-verifier.mjs` uses — through its own `Sim` (`createRunSim`); game objects get read-only body proxies so only recorded input moves the marble
- Runs upload an `m3i1:` input track to `POST /v1/marbles/runs`; the server replays it and only verified runs (with server-generated `m3g1:` ghosts) reach leaderboards
- `?map=workshop:<id>` opens published maps; the editor publishes only with a verified solution; uploads go through a moderation queue
- See `docs/architecture/ghost-racing.md` and `backend/README.md`

**Procedural courses** (`src/levels/procgen/`, `server/generate-course.mjs`, `backend/storage/services/daily.py`)
- Pure TS (no DOM, never `Math.random`/`Math.sin`): `(seed, difficulty)` → a plain v2 map with a recorded `solution`, validated by `level-lab` checks + autopilot with per-segment repair (≤3 passes). Same seed ⇒ byte-identical JSON in Node and Chromium
- `?map=gen:<d>:<seed>` plays one locally (unranked); `?map=daily` asks the server, which derives the seed from date + `MARBLES_DAILY_SALT`, generates and verifies once, and serves it as a workshop map — the client never generates ranked dailies
- Editor "Generate section" stamps a segment chain between two selected anchors (`procgen/section.ts`)
- See `docs/architecture/procgen.md`

**Offline, caching & deploy** (`sw/`, `scripts/pwa/`, `src/pwa/`, `.github/workflows/deploy.yml`)
- `vite-plugin-pwa` (Workbox `injectManifest`) precaches only the **shell** tier; **chapter packs** (maps, environments, tracks + shared lazy chunks) are cached on first play or from Settings → Offline; the **editor** is never precached. Tiers: `scripts/pwa/tiers.mjs`; `npm run check:precache` is the CI budget (`scripts/precache-budget.json`)
- Every file under `assets/` is emitted with a content hash (`assets/maps/x.<hash8>.json`): fetch them through `resolveAssetUrl` / `resolveAssetModelPath`, never by hand-built `assets/…` URLs. No `CACHE_VERSION` to bump: updates clean up after themselves
- `dist/version.json` (commit SHA) is shown in Settings → Offline; deploys go through `deploy.yml` and `scripts/verify-deploy.mjs` (COOP/COEP on the live host). See `docs/mobile-pwa.md`

**Zones & Initialization**
- `zone-setup/` - Zone loading and setup
- `zones/` - Individual zone implementations (50+ levels)
- `zones/methods/` - Zone utility functions
- `init/` - Filament engine initialization and asset loading

### Asset System

**Asset Directories** (`assets/`)
- `maps/` - Zone/level definitions
- `marbles/` - Marble definitions
- `materials/` - Material configurations
- `sounds/` - Audio definitions
- `schemas/` - JSON schema validation

**Contributing Assets**: See `docs/CONTRIBUTING.md` for detailed guidelines on creating new:
- Maps/Zones
- Marbles
- Sounds

### Rendering Pipeline

**Filament Integration** (WebGL2/WASM)
- Runtime 1.59.5 is vendored in `public/filament.{js,wasm}` from the release pinned in `scripts/filament.json` (`npm run vendor:filament`); there is no npm `filament` dependency. Compiled materials must come from the same release's `matc` (`npm run build:materials`). See `docs/FILAMENT_MATERIALS.md`
- Loaded via UMD pattern in `src/init/`
- Requires COOP/COEP headers for SharedArrayBuffer (configured in vite.config.js)
- Assets (GLTF, materials) loaded through Filament's asset pipeline
- Transform matrices sync physics positions to render entities

**Materials System** (`material-system.ts`)
- Manages marble appearance (color, roughness, metallic)
- Creates instances for rendering variations

### Physics Simulation

**Rapier3D Setup**
- Gravity: -9.81 m/s²
- World created in `src/init/`
- Step rate: configurable (typically 60 FPS)
- Static bodies for floors, walls, platforms
- Dynamic bodies for marbles with properties:
  - Radius: 0.5 units (configurable per marble)
  - Friction: 0.3-0.7 (marble-dependent)
  - Restitution: 0.6-1.0 (bounciness)

**Collision Detection**
- Contact detection for collectibles, goal zones
- Physics callbacks for gameplay events (bounce sounds, collectible pickup)

### Custom C++ WASM Physics Module

A native-speed physics helper module lives in `wasm/` and is compiled with
Emscripten to WebAssembly.  The JS façade in `src/wasm-bridge.js` wraps it and
provides transparent pure-JS fallbacks so the game always runs, even before the
WASM binary is built.

**Key functions exposed via Embind:**

| Function | Description |
|---|---|
| `computeDopplerRate` | Doppler playback rate for rolling sounds |
| `computeForceField` | Inverse-power-law attraction / repulsion |
| `computeSpringForce` | Hooke's-law spring with damping |
| `closestPointOnSegment` | Nearest point on a segment (grapple / rails) |

**Usage:**
```javascript
import { initMarblePhysicsWasm, getMarblePhysics, getPhysicsBackend } from './wasm-bridge.js';

// Initialize once (e.g. during game init) — loads WASM when built, else JS fallbacks
await initMarblePhysicsWasm();
console.log(getPhysicsBackend()); // 'wasm' | 'js-fallback'

// then anywhere in the game loop:
const force = getMarblePhysics().computeForceField(
    bh.x, bh.y, bh.z,       // field origin
    marble.x, marble.y, marble.z, // target
    20.0, 1.0, 0.5, 25.0    // strength, falloff, minDist, maxDist
);
body.applyImpulse(force, true);
```

**Building the WASM binary** (requires [Emscripten SDK](https://emscripten.org)):
```bash
npm run build:wasm
```
Output: `public/wasm/marble_physics.{js,wasm}`

## Development Patterns

### Adding a New Level

1. Write `assets/maps/<id>.json` with `"schemaVersion": 2`, using the primitives `box`/`ramp`/`mover`/`spinner`/`trigger` (built by `src/zone-setup/primitives.ts`) and the gameplay primitives `boost_pad`/`teleporter`/`magnet`/`rail` (lazy `src/zone-setup/gameplay-primitives.ts`). Example: `assets/maps/quantum_core.json`.
2. Register it in `assets/manifest.json`, and list it in a chapter's `levels` in `src/levels/campaign.js`.
3. Record a `solution` with `npm run level:lab -- assets/maps/<id>.json --waypoints '[[x,z],...]'`; `tests/levels/` replays it in `npm test`. A `model` (GLB) zone also needs a baked collider: `npm run level:lab -- assets/maps/<id>.json --bake --write` (the editor bakes on playtest/publish).
4. Use a factory zone (`src/zones/<name>.js` + `FACTORY_ZONES` in `src/zone-setup/registry.js`, then `node scripts/sync-zone-handlers.cjs`) only when primitives can't express the geometry. It still ships via a JSON map.

### Creating Game Logic

- **Game state**: Add to the matching `src/game/state/*.js` factory (mirrored onto the game by `bindGameState`)
- **New behaviour**: a slice class (`this.game: XxxHost`, host built from `Pick`s of `EngineContext` / `FrameState` / other slices) listed with `defineSlice` in its directory's `*_SLICES`, or a composed system in `src/game/systems/`
- **Physics events**: `game-loop/sync.ts` (fixed-step callback) and `MarbleRegistry.processCollisionEvents`
- **Rendering updates**: `RenderPipeline` (`game/systems/render-pipeline.ts`)
- **Input handling**: `InputSystem` (`game/systems/input-system.ts`) and `game-loop/frame-input.ts`

### Important Interfaces

**Rigid Body Properties** (Rapier)
```javascript
{
  type: 'dynamic' | 'fixed' | 'kinematic',
  position: { x, y, z },
  rotation: { x, y, z, w }, // quaternion
  linearVelocity: { x, y, z },
  angularVelocity: { x, y, z }
}
```

**Entity Transform** (Filament)
```javascript
// 16-element column-major 4x4 matrix
[m00, m10, m20, m30, m01, m11, m21, m31, ...]
// Conversion via quaternionToMat4() helper
```

## Key Implementation Details

### Transform Conversion
Rapier uses quaternions for rotation; Filament uses 4x4 matrices. The `quaternionToMat4()` function (in `math.ts`) handles this conversion for each frame.

### Game Loop Structure
1. **Physics**: `world.step()` advances simulation
2. **Logic**: Check game state, collectibles, goals, abilities
3. **Sync**: Extract physics transforms, convert to matrices
4. **Render**: Update Filament entities, render frame
5. **Input**: Process keyboard/mouse for next frame

### HUD System
`HUDManager` class manages canvas overlay rendering for:
- Score/stats display
- Ability cooldown bars
- Goal/objective markers
- UI state (level select, game over)

### Ability System
Special abilities use internal cooldown tracking:
- Missiles: 1.5s cooldown, with visual bar
- Bombs: 5s cooldown
- Black Holes: 5s cooldown, with visual bar
- Holo Platforms: 3s duration, 5s cooldown

## Performance Considerations

- **WASM Overhead**: Minimize Rapier<->JS calls; batch updates per frame
- **Rendering**: Filament handles draw optimization; limit entity count in complex zones
- **Audio**: Web Audio API integration in `audio.js`; respect playback limits
- **Memory**: Physics bodies/entities should be cleaned up when zones change

## Testing

- Unit tests in `tests/` and the headless level completability harness in `tests/levels/` (both run by `npm test`); Playwright e2e in `tests/e2e/`
- Backend: `python -m pytest backend/tests tests/test_marbles_api.py -q` (fake verifier; `MARBLES_TEST_REAL_VERIFIER=1` for the real one)
- Ranked determinism (browser ↔ server): `BASE_URL=http://localhost:5173/marbles/ node --experimental-strip-types --no-warnings tests/e2e/ranked-run.mjs` with `npm run dev` running; `tests/e2e/workshop-fullstack.mjs` also needs the API (`API_URL`)
- Procgen: `tests/test_procgen*.js`, `tests/levels/test_procgen*.js` (200 seeds × 5 difficulties; `PROCGEN_SEEDS=N` to shorten), `npm run test:e2e:procgen` (Node vs Chromium byte-equality; set `CHROMIUM_PATH` if Playwright's browser isn't installed)
- `npm run level:lab -- <map.json>` debugs one map headlessly (static checks, smoke, solution replay, autopilot)
- Check browser console for physics logs and rendering errors

## TypeScript Support

`tsconfig.json` type-checks all of `src/` (`.ts` plus `@ts-check` JS). Node tests run `.ts` via `--experimental-strip-types`, so keep TS erasable (no enums, namespaces or parameter properties) and import with explicit `.ts` extensions.

## Git & Contributing

- Branch naming: descriptive feature branches (e.g., `feature/new-zone-name`)
- Commit messages: concise, action-oriented
- Asset PRs: include manifest.json updates
- Code review: check for physics correctness, performance, asset validation

## Common Commands

```bash
# Development
npm run dev                    # Start dev server with hot reload
npm run build                  # Production build to dist/

# Types
npm run typecheck              # Strict tsc over all of src/, then src/sim/ alone without DOM types (typecheck:sim)
npm run typecheck:coverage     # Coverage ratchet (scripts/ts-coverage-baseline.json)
npm run gen:schema-types       # Regenerate src/types/generated/ from assets/schemas/
npm run test:e2e:actions       # Fire every ability/menu action on a loaded level (dev server on :5173)
npm run test:determinism       # Main-thread vs worker Rapier state, hashed per step (add -- --update to re-record)
npm run test:e2e:determinism   # Same scenario in Chromium must match the Node digests (starts its own server)
npm run test:wasm:parity       # WASM kernels vs JS fallbacks: fixed vectors + float32 ULP bound
npm run check:materials        # Vendored Filament runtime + compiled materials match the pin
node --experimental-strip-types --no-warnings server/ghost-verifier.mjs --self-test   # Run verifier smoke test
npm run level:lab -- <map.json> --bake --write   # Bake model-zone colliders (meshoptimizer/V-HACD) into the map
npm run level:lab -- <map.json> --catch          # Count wall-catch events on model trimeshes (60 s autopilot)
node --experimental-strip-types --no-warnings scripts/bench-model-colliders.mjs   # Raw vs baked model colliders

# Perf budget (needs `npm run build` first; see docs/RENDER_BACKENDS.md)
npm run bench:levels -- --check   # ?bench=<map> frame-time run of every map vs scripts/perf-budget.json
npm run bench:levels -- --update  # re-record the baseline after an intended cost change

# Review & Debug
# Check console in browser for physics logs and rendering status
# Inspect Elements to debug HUD/canvas rendering
# Use browser DevTools to profile rendering performance
```

## Known issues / blockers

- Level Format v2 (#451) resolved the dev-only zone backlog. The 11 post-August JS zones were ported to v2 JSON maps or deleted, and the manifest now ships 44 maps across 5 campaign chapters. `DEV_LEVELS` (38 entries) is sandbox-only: each entry carries a `devOnly` reason, and `tests/levels/test_dev_levels_policy.js` enforces that. Do **not** add new JS zones/levels without a JSON map. See `docs/architecture/level-pipeline.md`.
- `pinball-zone.js`, `plinko-zone.js`, `helix-zone.js` (and `createSpiralZone` in `zones/methods/track-creation.ts`) pass `rotY` as a **roll**. This was preserved exactly during the `quatFromEuler` → `quatFromYawPitchRoll` migration, but it looks unintended; revisit when those levels are ported to v2.
- Held-key movement is a raw impulse that isn't scaled by mass, so light marbles accelerate much harder. Recorded level `solution`s are tied to the reference marble (`classic_red`).
- `docs/backups/` (including the `_backup_*` files and `orphan-react-stack/`) is intentionally archived and excluded from `tsconfig.json` — not dead weight to clean up, already correctly documented in AGENTS.md's "Non-obvious gotchas".
- `npm run lint` and `npm run typecheck` are clean (2026-11-21). `typecheck` is strict (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `erasableSyntaxOnly`) and covers all of `src/` plus `scripts/level-lab.mjs`; JS is checked only where a file has `// @ts-check`, and every `src/` file now does or is `.ts`. `npm run typecheck:coverage` (CI) fails if typed files / typed LOC share drop or suppressions grow — run `node scripts/ts-coverage.mjs --update` after raising coverage. Map/marble/sound types are generated from `assets/schemas/*.json` (`npm run gen:schema-types`; `validate:assets` checks they are fresh). See `docs/architecture/language-strategy.md`.
- Browser Rapier 0.21 uses external `@dimforge/rapier3d` WASM, shared by the main thread and both worker builds; Node uses the matching `@dimforge/rapier3d-compat`. With the lockfile's build tools, the entry is ~651 KB, with ~291 KB Rapier glue per build and a single ~3.08 MB WASM asset; `scripts/bundle-budget.json` budgets these and worker chunks separately. Vite targets Chrome/Edge 107, Firefox 104, and Safari 16 or newer (native top-level await). Typed-only class fields must be `declare foo: T`.
- Rapier is pinned exactly (`0.21.0`). Any solver change invalidates the recorded level `solution`s and the determinism digests (`tests/fixtures/physics-determinism.json`); re-record both when upgrading. `World.updateSceneQueries()` no longer exists: scene queries see new colliders only after a step. See `docs/architecture/physics-determinism.md`.
- `model` (GLB) zones collide with the `bakedCollider` stored in the map, built at author time by `level:lab --bake` or the editor (`src/mesh-tools/bake.ts`; meshoptimizer + V-HACD in the lazy `public/wasm/mesh_tools.wasm`, which only weld has a JS fallback for). The runtime, ranked runs and the verifier never run V-HACD, and the headless world never fetches a GLB: an unbaked model zone is a box fallback there. Re-bake after changing a GLB (`tests/test_model_collider_acceptance.js` fails on a stale bake); a re-bake changes ranked world fingerprints for that map. Not implemented: sidecar `.col.bin`, moving (kinematic) model zones. See `docs/architecture/level-pipeline.md` → "Model zone colliders".
- Do not build the WASM module with `-ffast-math`, and do not set a material parameter the `.mat` does not declare: Filament aborts instead of throwing (`docs/FILAMENT_MATERIALS.md`).
- Marble restitution is capped at 1 except for the compatibility entries in `assets/marbles/_bouncy-cap.json` (at most 40 exceptions, capped at 1.5). Preserve their values for ranked replays and leaderboards; rebalancing requires a ranked version/epoch. Regenerate `src/marbles_data.js` after changing marble assets.
- Ranked runs turn abilities, power-ups and rivals off (they aren't part of the recorded input), and must run on the main-thread backend at 60 Hz. Browser ↔ server bit-equality is tested on Chromium/V8; another engine whose `Math.sin` differs while building level geometry gets a `world-mismatch` rejection rather than a wrong rank.
- `backend/core/app_storage_manager.py` is the single copy of the legacy monolithic storage module (the byte-identical `backend/shared/hf/` duplicate was removed 2026-09-26; nothing imported either). The live API is `backend/storage/` (`uvicorn storage.main:app`).
- The WebGPU boot probe (`src/webgpu/boot-probe.js`, run from `InitCore.init()` before Filament loads) is **not** a hard requirement: on failure Filament still boots on WebGL2, `window.webgpuProbe.ok === false`, `window.rendererFallbackReason` is set, and particles/gpu-chores run on the CPU. The probe requests a descriptor sized to the particle + chores working set, matches the WebGL `powerPreference`, and allows one device recovery after a loss. `?renderer=simple` is a dev/e2e-only flag. See `docs/WEBGPU_BOOT_PROBE.md` and `docs/RENDERER_FALLBACK.md`.
- The main pass goes through `RenderBackend` (`render-pipeline.ts`; `FilamentWebGL2Backend` / `FilamentWebGPUBackend` in `rendering/render-backends.ts`). `?renderer=webgpu` is gated and **always falls back to WebGL2 today**, because the vendored Filament web build has no WebGPU backend. Context attributes, the WebGPU adapter preference and MSAA/TAA all come from one `ContextProfile` (`rendering/context-profile.js`), so don't set them anywhere else. `?stressMarbles=N` spawns ballast marbles and `GpuMarbleCuller` batches marble culling through gpu-chores. See `docs/RENDER_BACKENDS.md`.

- Frame-time budget: `?bench=<mapId>&seconds=N` replays a level's recorded `solution` and reports `window.benchResult` (`src/perf/`); `scripts/bench-levels.mjs` runs every map and CI ratchets p95 CPU time and median draw calls (+15 %) against `scripts/perf-budget.json`, recorded on SwiftShader, not a real GPU. `ContextProfile` defaults (`desynchronized`, `powerPreference`, MSAA/TAA, render scale) have **not** been tuned from data yet: see "ContextProfile choices" in `docs/RENDER_BACKENDS.md` before changing them.

## Resources

- **Filament Docs**: https://google.github.io/filament/
- **Rapier3D**: https://rapier.rs/
- **WebGPU Boot Probe**: See `docs/WEBGPU_BOOT_PROBE.md`
- **GPU Chores**: See `docs/GPU_CHORES.md`
- **Physics determinism**: See `docs/architecture/physics-determinism.md`
- **Filament runtime + materials**: See `docs/FILAMENT_MATERIALS.md`
- **Render Backends**: See `docs/RENDER_BACKENDS.md`
- **Asset Contributing**: See `docs/CONTRIBUTING.md`
- **Game Design Analysis**: Historical snapshot — see `docs/GAME_ANALYSIS.md` (archived; 7-level era)

## Notes

- The game dynamically loads zones and marbles from asset definitions
- Audio system integrated via `audio.js` with spatial/collision-triggered sounds
- HUD overlays on canvas; separate from Filament rendering
- Physics and rendering stay in sync via transform synchronization each frame
- Zone-specific methods in `zones/methods/` provide utilities for collision detection and zone interactions
