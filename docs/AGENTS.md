# Marbles 3D Game - Agent Guide

> **Superseded for agent ops** by root [AGENTS.md](../AGENTS.md). This file is a historical reference only — many sections describe archived React/sequencer surfaces and outdated project layout.

This document provides essential information for AI coding agents working on the Marbles 3D project.

## Project Overview

**Marbles** is a browser-based 3D marble roller game that combines:
- **Physics Simulation**: Rapier3D-Compat for realistic physics (gravity: -9.81 m/s²)
- **3D Rendering**: Google Filament (WASM) for high-performance WebGL2 rendering
- **Build System**: Vite for development and production builds
- **UI Layer**: Vanilla HTML HUD (`index.html`, `hud-manager.js`); React stack archived under `docs/backups/orphan-react-stack/`
- **Backend**: Python FastAPI with Google Cloud Storage integration
- **WASM physics helpers**: C++ numeric kernels (`wasm/`) — see `docs/architecture/language-strategy.md`

The game features **24 manifest JSON levels** in normal play (plus 52 `DEV_LEVELS` lab entries with `?devLevels=1`), diverse zones, scoring goals, checkpoints, collectibles, power-ups, and marble types defined in `assets/marbles/`.

## Technology Stack

| Component | Technology | Version / Notes |
|-----------|------------|-----------------|
| Build Tool | Vite | ^7.3.1 |
| 3D Engine | Filament (Google) | 1.59.5, vendored from the release pinned in `scripts/filament.json`, loaded via global `filament.js` script tag |
| Debug Renderer | Simplified WebGL2 | Opt-in with `?renderer=simple`, shares Rapier/game state through a Filament-like adapter |
| Physics Engine | Rapier3D-Compat | 0.21.0, pinned exactly (`@dimforge/rapier3d-compat`) |
| Language | JavaScript (ES Modules) + TypeScript/TSX | Mixed codebase |
| UI Framework | React | Used in sequencer/importer modals |
| Backend | Python + FastAPI | Storage API for songs/samples/shaders |
| Cloud Storage | Google Cloud Storage (GCS) | Via `google-cloud-storage` |
| Caching | `aiocache` (memory) | In Python backend |
| Deployment | Paramiko (SFTP) | `deploy.py` uploads `dist/` to remote server |
| CI/CD | GitHub Actions | Node 20, pnpm 9, Emscripten 3.1.50 |
| Devcontainer | Ubuntu base | Node LTS, Python 3.11, Emscripten 3.1.50, VNC |

## Project Structure

```
marbles/
├── index.html              # Main HTML entry point with UI overlay (~2750 lines)
├── package.json            # Dependencies and npm scripts
├── vite.config.js          # Vite configuration with COOP/COEP headers
├── tsconfig.json           # TypeScript configuration (strict, noEmit)
├── deploy.py               # Python deployment script (SFTP to remote server)
├── .eslintrc.js            # ESLint configuration
├── .prettierrc             # Prettier configuration
├── .devcontainer/          # Devcontainer config (Dockerfile + devcontainer.json)
├── public/                 # Static assets
│   ├── baked_color.filmat  # Pre-compiled Filament material
│   ├── custom_material.mat # Source material definition
│   ├── filament.js         # Filament JS loader
│   └── filament.wasm       # Filament WASM binary
├── src/                    # Source code (typed: `npm run typecheck`, ratchet `npm run typecheck:coverage`)
│   ├── main.js             # Builds MarblesGame: state, feature slices, composed systems
│   ├── game/
│   │   ├── systems/        # Composed systems (PhysicsWorld, InputSystem, RenderPipeline, …) + slice-composition.ts
│   │   ├── create-runtime.ts # Builds the composed systems against the typed GameHost
│   │   ├── state/          # Game state slices (createGameState / bindGameState)
│   │   ├── headless/       # Headless game used by tests and the level lab
│   │   ├── network/        # Multiplayer + cloud client
│   │   └── physics-worker/ # Worker-side Rapier backend
│   ├── init/               # Boot, menus, settings, level loading (INIT_SLICES)
│   ├── game-loop/          # Frame slices: input, camera, effects, sync.ts (GAME_LOOP_SLICES)
│   ├── game-logic/         # Goals, checkpoints, collectibles, medals (GAME_LOGIC_SLICES)
│   ├── abilities/          # Ability registry + ability slices (ABILITY_SLICES)
│   ├── zone-setup/         # Zone dispatch, v2 primitives, environment (ZONE_SETUP_SLICES)
│   ├── zones/              # Factory zones (`createXxxZone(game, offset)`, @ts-check)
│   │   └── methods/        # Zone-building slices (ZONE_METHOD_SLICES)
│   ├── editor/             # Map editor (lazy chunk)
│   ├── levels/             # Campaign, catalog (manifest JSON + optional DEV_LEVELS), map normalize
│   ├── levels.ts           # Dev-only level definitions (?devLevels=1)
│   ├── types/              # Shared host / engine / map types; generated/ = schema types
│   ├── rendering/, webgpu/, gpu-chores/  # Rendering, WebGPU probe + particles, GPU jobs
│   ├── audio/        # Audio system with spatial sounds
│   ├── hud-manager.ts      # HUD rendering and state display
│   ├── material-system.ts, material-presets.ts  # Material management
│   ├── math.ts             # quaternionToMat4 helper
│   ├── sphere.ts           # UV sphere generator with TBN frames
│   ├── cube-geometry.ts    # Cube vertex/index buffers
│   └── assets/             # Asset registry, GLB / track loaders
├── storage/                # Python FastAPI backend (modular)
│   ├── main.py             # FastAPI app entry point
│   ├── config.py           # GCS storage map config
│   ├── models.py           # Pydantic models
│   ├── cache.py            # Caching setup
│   ├── client.py           # GCS client initialization
│   ├── io.py               # I/O utilities
│   ├── routes/             # API routers (admin, songs, samples, music, shaders, storage, health)
│   └── services/           # Business logic (index, sync)
├── universal/              # Standalone utilities
│   └── app_storage_manager.py # Monolithic FastAPI duplicate (legacy)
├── docs/backups/
│   ├── orphan-react-stack/     # Archived React sequencer / importers (non-runtime)
│   └── experimental-wasm-renderer/  # Archived WebGPU experiment (non-runtime)
├── wasm/                   # MarblePhysics C++ helpers (Emscripten → public/wasm/)
├── assets/                 # Game assets
│   ├── maps/               # Level definitions
│   ├── marbles/            # Marble definitions
│   ├── schemas/            # JSON schemas for validation
│   ├── sounds/             # Sound definitions
│   └── manifest.json       # Asset registry
├── scripts/                # Build/validation scripts
│   ├── validate-assets.cjs # JSON asset validation against schemas
│   └── verify_syntax.js    # Syntax verification
└── .github/workflows/      # CI/CD workflows
    ├── debug_build.yml     # Build workflow (Node 20, Emscripten)
    └── codespaces-prebuild.yml # Devcontainer validation
```

## Build and Development Commands

```bash
# Development server (serves on localhost with hot reload)
npm run dev

# Production build (outputs to dist/)
npm run build

# Preview production build locally
npm run preview
```

## Code Organization & Architecture

### Composed Game Architecture

`src/main.js` builds the `MarblesGame` object by composition; there are no mixins
(`method-installer.js` and every `install*Methods`/`apply*Methods` helper are gone):

```javascript
function buildGame(host) {            // host: MarblesGameHost (src/types/marbles-game-host.ts)
    bindGameState(host, createGameState());
    composeSlices(host, GAME_SLICES);   // one instance per slice class, at host[spec.key]
    createRuntime(host);                // PhysicsWorld, InputSystem, RenderPipeline, …
    host.campaignProgress = new CampaignProgress(); // …and the other services
}
forwardSliceMethods(MarblesGame, GAME_SLICES); // game.foo() → game[sliceKey].foo()
```

- **Feature slices** (`init/`, `game-loop/`, `game-logic/`, `abilities/`, `zone-setup/`,
  `zones/methods/`) are classes holding the game as `this.game`, each typed against a
  narrow `*Host` interface. Each directory index exports `*_SLICES`
  (`defineSlice(key, Class, methods)`) and a `*SlicesHost` type.
- **Composed systems** (`src/game/systems/*.ts`) are built by `create-runtime.ts`
  against `GameHost`; `main.js` forwards an explicit method list to each.
- Forwarders are explicit allowlists: a duplicate name, a missing method or a key
  collision throws at startup. See `docs/architecture/README.md`.

### State Management

The `MarblesGame` constructor initializes a monolithic state object with ~300 lines of property assignments, tracking:
- `this.marbles` — active marble objects
- `this.staticBodies` / `this.staticEntities` — level geometry
- `this.dynamicObjects` — moving/rotating platforms
- `this.checkpoints`, `this.collectibles`, `this.powerUps`
- `this.activeEffects`, ability cooldowns, energy bars
- Camera state, input keys, gamepad state, HUD references

### Level & Zone System

- **Production levels** live in `assets/maps/*.json` + `assets/manifest.json`, loaded via `src/levels/catalog.js`.
- **Dev levels** remain in `src/levels.ts` (`DEV_LEVELS`) for WIP content when `?devLevels=1`.
- **Zones** are created via `game.createZone(zone)` (`zone-setup/core.ts`): v2 primitives are built by `zone-setup/primitives.ts`; stamp zones dispatch through `zone-setup/registry.js` to lazily loaded factory functions in `src/zones/*.js`.
- There are 50+ zone implementations covering themes like frostbite caverns, toxic swamps, volcano, laser grids, cyber ice tracks, neon alleys, gravity wells, and more.

### Physics + Rendering Sync

- **Rapier** handles all physics simulation.
- **Filament** handles all rendering.
- Every frame, physics transforms are extracted from rigid bodies, converted via `quaternionToMat4()`, and applied to Filament renderable entities via `TransformManager`.
- Scale is applied separately by multiplying the upper 3x3 matrix columns.
- For agent/browser debugging, `?renderer=simple` uses the same game loop and Rapier state but draws a reduced WebGL2 top-down view. Check `window.rendererType`, `window.usingSimpleRenderer`, and `window.rendererFallbackReason` before assuming which renderer is active. See `docs/RENDERER_FALLBACK.md`.
- For performance debugging, use `?perf=1` or `?fps=1` and press `F2` to toggle the FPS/frame-time overlay. `window.perfMonitor.getLevelSummary()` and `window.perfLevelLoads` expose sampled level metrics; see `docs/PERFORMANCE_BASELINE.md`.
- Filament static box visuals are auto-batched after zone creation. Use `?staticBatch=0` / `?noStaticBatch` to compare the pre-batch path; physics fixed bodies remain individual.
- CPU-side visual culling is enabled by default on the Filament path. Use `?culling=0`, `?noCulling`, or `?noCull` for A/B checks. It hides culled static batches from the Filament scene and skips far power-up, collectible, and visual-particle transform writes while leaving physics/gameplay state active.

### React / TSX UI Layer

A subset of the project uses React/TypeScript:
- `src/components/MainLayout.tsx`, `AISwarmModal.tsx`, `ImportRbsModal.tsx`
- `src/sequencer/EffectsChain.tsx`, `src/sequencer/SequencerGrid.tsx`
- `src/importers/ai-song/` and `src/importers/rbs/` — importer logic and modals

### Math & Geometry Helpers

- `src/math.ts` — `quaternionToMat4()`, `quatFromYawPitchRoll()`
- `src/sphere.ts` — `createSphere()` generates UV spheres with TBN frame quaternions
- `src/cube-geometry.ts` — Cube vertex and index buffer generation

## Development Conventions

### Code Style (from `.eslintrc.js`)
- Extends: `eslint:recommended`, `@typescript-eslint/recommended`
- Target: ES2021+, modules
- `prefer-const: error`, `no-var: error`
- `max-len: warn` (100 characters)
- `complexity: warn` (max 10)
- `max-params: warn` (max 4)
- `no-bitwise: off` (allowed for performance work)
- `no-console: off` (debugging allowed)

### Formatting (from `.prettierrc`)
- Semi: true
- Single quotes
- Trailing commas: `es5`
- Print width: 100
- Tab width: 2 spaces
- End of line: `lf`

### TypeScript (from `tsconfig.json`)
- `target: ES2022`, `module: ESNext`, `moduleResolution: node`
- `strict: true` (all strict flags enabled)
- `allowJs: true`, `checkJs: false` — JS files can import TS, but JS is not type-checked
- `noEmit: true` — TypeScript is used for type-checking only; Vite handles compilation
- `isolatedModules: true`

### General Conventions
- Use **ES Modules** with `.js` extension in imports
- Use `this.Filament.*` and `RAPIER.*` namespaces explicitly
- Physics-related names: `rigidBody`, `world`, `collider`
- Visual-related names: `entity`, `material`, `mesh`
- No `_` prefix convention for private members

## Testing Strategy

### Automated Tests
- **No test runner script** is defined in `package.json`.
- **5 React component tests** exist in `src/__tests__/` using `@testing-library/react` patterns:
  - `AISwarmModal.test.tsx`
  - `EffectsChain.test.tsx`
  - `MainLayout.test.tsx`
  - `RbsParser.test.ts`
  - `SequencerGrid.test.tsx`
- These tests are shallow UI tests for the sequencer/importer components and are **not wired to run automatically**.
- **There are no automated tests for the core 3D game logic.**

### Manual Testing
1. Run `npm run dev` and open the browser
2. Verify marbles fall and collide with level geometry
3. Test all camera modes and controls
4. Check that scoring works in goal zones
5. Verify respawn when marbles fall below the level

### Browser Requirements
- WebGL2 support
- WASM support
- SharedArrayBuffer (requires COOP/COEP headers — configured in Vite)

## Deployment & CI/CD

### Deployment (`deploy.py`, `.github/workflows/deploy.yml`)
```bash
npx vite build                  # the committed WASM binaries are used as-is
export DEPLOY_TOKEN=...         # never commit it
python deploy.py                # zips dist/ and uploads it through the storage service
node scripts/verify-deploy.mjs https://<site>/marbles/ "$(git rev-parse HEAD)"
```

Pushes to `main` deploy automatically once "Marbles CI" is green (`deploy.yml`, `production`
GitHub Environment). `scripts/deploy.py` is the legacy SFTP uploader (`SFTP_PASSWORD` from the environment).

### GitHub Actions
**`.github/workflows/debug_build.yml`**:
- Triggers on push to `main`/`debug-ci` and pull requests to `main`
- Sets up Node 20, pnpm 9, Emscripten 3.1.50
- Runs `npm install` → `npm run build`
- Uploads `dist/`, `public/*.wasm`, `public/*.js` as artifacts (7-day retention)

## Security Considerations

- Deploy credentials come from the environment (`DEPLOY_TOKEN`, `SFTP_PASSWORD`). An earlier revision of `deploy.py` / `scripts/deploy.py` committed a deploy token and an SFTP password: they remain in git history, so they must be rotated.
- The Python backend (`storage/`) has hardcoded CORS origins allowing `localhost` and `*.1ink.us` domains.

## Important Configuration

### Vite Configuration (`vite.config.js`)

Critical for SharedArrayBuffer support:
```javascript
server: {
  headers: {
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Opener-Policy': 'same-origin',
  }
}
```

Dependencies excluded from optimization (WASM modules):
- `filament`
- `@dimforge/rapier3d-compat`

Static asset handling:
```javascript
assetsInclude: ['**/*.wasm', '**/*.filmat']
```

### Material System

The game uses custom Filament materials (`public/custom_material.mat` and variants):
- Parameters: `baseColor` (float3), `roughness` (float)
- Shading model: lit, opaque
- Compiled to `public/baked_color.filmat` by `npm run build:materials` (see `docs/FILAMENT_MATERIALS.md`)

### Devcontainer

The project includes a `.devcontainer/` configuration for GitHub Codespaces:
- **Base image**: `mcr.microsoft.com/devcontainers/base:ubuntu`
- **Node**: LTS with node-gyp dependencies
- **Python**: 3.11 with tools
- **Emscripten**: 3.1.50 (installed at `/opt/emsdk`)
- **Desktop**: VNC access via port 6080
- **Forwarded ports**: 3000, 5173, 6080, 8080

### MarblePhysics WASM (`wasm/`)

Custom C++ helpers for batched float kernels (force fields, damping). Built with Emscripten; consumed via `src/wasm-bridge.js`. See `docs/architecture/language-strategy.md` for when to add C++ vs JS.

Archived WebGPU renderer: `docs/backups/experimental-wasm-renderer/` (not on the game runtime path).

## Common Issues & Troubleshooting

1. **Filament WASM loading**: The module uses a UMD pattern with dynamic import. The loading code captures the module via a `loadClassExtensions` hook.
2. **SharedArrayBuffer errors**: Ensure Vite dev server headers are configured correctly (COOP/COEP).
3. **Physics-Visual sync**: Always use `quaternionToMat4()` for transform conversion. Remember to apply scale separately.
4. **Marble scaling**: Physics radius and visual scale are separate. The `scale` property in marble objects is typically `radius / 0.5`.
5. **Python backend dependencies**: There is no `requirements.txt` or `pyproject.toml`. Required packages (fastapi, uvicorn, pydantic, google-cloud-storage, aiocache, paramiko) must be installed manually.

## File Modification Guidelines

- **Adding new campaign levels**: Create `assets/maps/<id>.json`, register in `manifest.json`, use zone `type` stamps from `registry.js`. See `docs/CONTRIBUTING.md` and `docs/architecture/level-pipeline.md`.
- **Adding dev/WIP levels**: Optional entry in `src/levels.js` behind `?devLevels=1`.
- **Adding marble types**: Extend the marble data in `src/marbles_data.js` or `src/game/systems/marble-registry.js`
- **Modifying physics**: Use Rapier APIs via `RAPIER.*` namespace after `RAPIER.init()`
- **Modifying rendering**: Use Filament APIs via `this.Filament.*` after initialization
- **Modifying UI**: Edit React/TSX files in `src/components/` or `src/sequencer/`
- **Material changes**: Edit the `.mat` source in `public/`, then `npm run build:materials` (uses the `matc` of the Filament release pinned in `scripts/filament.json`) and commit the binary plus `scripts/materials.lock.json`
- **Python backend changes**: Prefer editing files under `storage/routes/` and `storage/services/` rather than the monolithic `universal/app_storage_manager.py`
- **Asset validation**: Run `node scripts/validate-assets.cjs` to validate JSON assets against schemas
