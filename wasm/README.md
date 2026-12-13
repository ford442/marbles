# MarblePhysics WASM Module

A custom C++ WebAssembly module that offloads performance-critical physics math
to native-speed code compiled with [Emscripten](https://emscripten.org/).

## Toolchain pin

| Component | Version | Where |
|-----------|---------|--------|
| **Emscripten** | **3.1.50** | CI (`.github/workflows/debug_build.yml`), devcontainer |
| CMake | ≥ 3.20 | `wasm/CMakeLists.txt` |
| C++ | 17 | `-std=c++17` |

`wasm/build.sh` pins and activates 3.1.50 itself (via `emsdk install`/`activate`)
whenever it can find an emsdk checkout (`$EMSDK`, `/opt/emsdk`,
`/content/build_space/emsdk`, or `/root/emsdk`), so a plain `npm run build:wasm`
already matches CI. To do it manually:

```bash
# Example with emsdk
./emsdk install 3.1.50
./emsdk activate 3.1.50
source ./emsdk_env.sh
npm run build:wasm
```

After editing `wasm/marble_physics.cpp`, always rebuild and commit both
`public/wasm/marble_physics.{js,wasm}`. CI runs `npm run check:wasm` to fail on
stale artefacts.

## Features

| Function | Description |
|---|---|
| `computeDopplerRate` | Doppler playback-rate multiplier for rolling sounds |
| `computeForceField` / `*Out` / `Batch` | Inverse-power-law attraction / repulsion (Batch is SIMD128-vectorized) |
| `computeSpringForce` / `*Out` | Hooke's-law spring with velocity damping (grapple) |
| `closestPointOnSegment` / `*Out` | Nearest point on a segment (rails) |

Every kernel has a caller in `src/` and a benchmark; uncalled kernels are
deleted rather than kept "for later" (see the boundary rule in
`docs/architecture/language-strategy.md`).

Prefer `*Out` and batch APIs from game code — they avoid Embind object allocation
and cross the JS/WASM boundary with `HEAPF32` copies only when
`count >= WASM_HEAP_BATCH_MIN` (200). Scalar game loops use `compute*Into` with a
reusable `Float32Array(3)` scratch buffer.

## mesh_tools (author-time only)

A second target, `public/wasm/mesh_tools.{js,wasm}` (~16 KB glue, ~160 KB
WASM), wraps the vendored **meshoptimizer** and **V-HACD 4** (pins and update
steps: `third_party/PINS.md`). It processes GLB track meshes into Rapier
colliders when a map is authored. Only the map editor (collider bake on
playtest / check / publish) and `level:lab --bake` load it, through
`src/mesh-tools/mesh-tools.ts`. The game runtime never imports it,
`check:bundle` rejects `src/mesh-tools/` in the entry chunk, and the service
worker does not precache it.

| Function | Description |
|---|---|
| `weld(positions, indices, epsilon)` | Merge vertices within `epsilon` (deterministic grid weld); drops degenerate triangles. Mirrored exactly by the JS fallback `src/mesh-tools/weld.ts` |
| `simplify(positions, indices, targetError, lockBorder)` | `meshopt_simplify` to a relative error; compacts the vertex buffer |
| `convexDecompose(positions, indices, {maxHulls, resolution, maxVertsPerHull, …})` | V-HACD 4 (single-threaded) → `{ hulls: [{ positions, indices }] }` |
| `optimizeForRender(positions, indices, overdrawThreshold)` | Vertex cache + overdraw + fetch order; returns the remap |
| `version()` | `"meshoptimizer 250; v-hacd 4.1"`, recorded in every bake |

Invalid input returns `{ error }` instead of throwing; the TS wrappers throw.
`weld` is the only function with a JS fallback: without the WASM, the editor
bakes `trimesh`/`auto` zones as welded (not simplified) trimeshes, and it
refuses to bake `hulls` (or `auto` on a kinematic zone) with "mesh tools
unavailable".

The vendored code builds with `-w` (not `-Werror`) and the same float flags
as `marble_physics` (`-ffp-contract=off`, no `-ffast-math`). The Debug build
instruments it with ASan too, and CI runs `tests/test_mesh_tools_parity.js`
against it (`MESH_TOOLS_WASM_DIR=wasm/build-debug`).

Bakes don't depend on bit-equal V-HACD output across machines: V-HACD runs
only at author time and its result is stored in the map, so ranked replays
and the server verifier build the same colliders without running it. See
`docs/architecture/level-pipeline.md` → "Model zone colliders".

## Directory Structure

```
wasm/
├── CMakeLists.txt        Build configuration (Emscripten + Embind)
├── build.sh              One-shot build script → public/wasm/
├── marble_physics.cpp    C++ implementation + Embind exports
├── mesh_tools.cpp        meshoptimizer + V-HACD Embind wrapper (author-time)
├── vhacd_impl.cpp        V-HACD's single implementation TU (threading off)
├── third_party/          Vendored meshoptimizer + V-HACD (PINS.md)
└── README.md             This file
```

## Prerequisites

1. **Emscripten SDK 3.1.50** (or compatible 3.1.x)

   ```bash
   git clone https://github.com/emscripten-core/emsdk.git ~/emsdk
   cd ~/emsdk
   ./emsdk install 3.1.50
   ./emsdk activate 3.1.50
   source ./emsdk_env.sh
   ```

2. **CMake** ≥ 3.20

## Building

```bash
# From the repo root:
npm run build:wasm
npm run check:wasm          # fail if cpp newer than public/wasm

# Or directly:
cd wasm && ./build.sh

# Debug + AddressSanitizer build, for local testing only:
cd wasm && ./build.sh --debug
```

Output files are written to `public/wasm/`:
- `marble_physics.js`   — Emscripten-generated JS glue code
- `marble_physics.wasm` — Compiled WebAssembly binary
- `mesh_tools.{js,wasm}` — author-time mesh tools (see below)

`./build.sh --debug` builds with `-O0 -g -fsanitize=address` into
`wasm/build-debug/` instead (not copied to `public/wasm/`) so a Release build
is never accidentally shipped with sanitizer instrumentation. Unlike the
Release build it also allows the `node` environment (`-sENVIRONMENT` includes
`node`, not just `web,worker`), so it can be loaded directly under Node —
write a small script that `import()`s `wasm/build-debug/marble_physics.js`
with `wasmBinary`/`locateFile` pointed at that directory (same pattern
`tests/test_wasm_bridge_wasm.js` uses for the Release build) and call the
batch/scalar functions directly to exercise them under ASan.

## JavaScript Usage

The module is consumed through `src/wasm-bridge.js`, which provides
automatic fallback to pure-JS implementations when the WASM binary is
not available:

```javascript
import { initMarblePhysicsWasm, getMarblePhysics } from './wasm-bridge.js';

await initMarblePhysicsWasm();
const physics = getMarblePhysics();

// Prefer Into (no object alloc) for scalar hot paths:
const scratch = new Float32Array(3);
physics.computeForceFieldInto(scratch, bhX, bhY, bhZ, mx, my, mz, 20, 1, 0.5, 25);
body.applyImpulse({ x: scratch[0], y: scratch[1], z: scratch[2] }, true);

// Batched path when entity count > FORCE_BATCH_THRESHOLD (8); WASM HEAP path ≥ 200
physics.computeForceFieldsBatch(positions, strengths, outForces, count, ...);
```

Benchmark: `node scripts/benchmark-wasm-bridge.mjs [--wasm]` (see `docs/PERFORMANCE_BASELINE.md`).

WASM loads by default when `public/wasm/marble_physics.wasm` exists. Use `?wasmPhysics=0` to force JS fallbacks for A/B testing. The perf overlay (`?perf=1`, F2) shows `physics: wasm | js-fallback | pending`.

## Tests

```bash
npm run test:wasm:parity    # C++ vs JS fallbacks (requires built wasm), incl. mesh_tools weld
npm run test:unit           # check:wasm + parity + all unit tests

# Throughput benchmark for the SIMD batch kernels (1000 entities):
node tests/benchmark_wasm_batch_simd.mjs
# ...or compare against a previously built binary (e.g. checked out from git
# history before a WASM perf change) to measure improvement:
node tests/benchmark_wasm_batch_simd.mjs --baseline-dir /path/to/old/public/wasm
# ...and fail unless named kernels improve >= 20%:
node tests/benchmark_wasm_batch_simd.mjs --baseline-dir /path/to/old/public/wasm \
    --require computeForceFieldsBatch
```

## Adding New Functions

1. Implement the function in `marble_physics.cpp` (+ `*Out` / `Batch` variants when hot).
2. Register in the `EMSCRIPTEN_BINDINGS` block.
3. Add JS fallback(s) in `src/wasm-bridge.js` under `jsFallback`.
4. Add parity tests in `tests/test_wasm_bridge.js` and `tests/test_wasm_bridge_wasm.js`,
   and a kernel entry (generator, term scale, ULP bound) in `tests/test_wasm_parity_ulp.js`.
   Write SIMD kernels with the scalar kernel's comparisons, not their negations,
   so a NaN takes the same path in both.
5. `npm run build:wasm` and commit `public/wasm/*`.

## Link flags (release)

See `wasm/CMakeLists.txt`:

- `-O3 -fno-math-errno -fno-trapping-math -ffp-contract=off`, `-sASSERTIONS=0`.
  **Not** `-ffast-math`: results must be the same bits on every machine and
  NaN / infinity must behave as in the JS fallbacks. `npm run test:wasm:parity`
  holds each kernel to a float32 ULP bound against them
  (`tests/test_wasm_parity_ulp.js`); benchmark and ULP tables are in
  `docs/PERFORMANCE_BASELINE.md` → "Float semantics".
- `-msimd128` and `-mnontrapping-fptoint` on **both** compile and link lines
  (target features must reach any link-time codegen)
- `-sMODULARIZE=1` + `EXPORT_NAME=MarblePhysicsModule`
- `INITIAL_MEMORY=2MB` (Debug: 32MB, ASan shadow memory needs it),
  `ALLOW_MEMORY_GROWTH=1`, `MAXIMUM_MEMORY=64MB`. The module is instantiated
  on the main thread and in the physics worker, and its only heap users are a
  12-byte scalar scratch and the force-field batch buffers (28 B/entity).
  `WasmBatchRunner` re-derives its `HEAPF32` views when growth swaps the
  buffer (covered by the memory-growth parity test).
- `-sMALLOC=emmalloc` (~4.7 KB smaller `.wasm` than dlmalloc; the bridge only
  mallocs when a batch outgrows its buffers), `-sFILESYSTEM=0`,
  `-sSUPPORT_LONGJMP=0`
- `-sSTRICT=1` — rejects legacy settings (`ELIMINATE_DUPLICATE_FUNCTIONS` was
  dropped for this; it was already a no-op)
- `-flto` was evaluated and is **not** enabled: single TU, glue grew 15 B.
  Size table per flag: `docs/PERFORMANCE_BASELINE.md` → "WASM build flags".
- `--closure 1` minifies the JS glue (~31 KB → ~15 KB raw, ~9 KB → ~6 KB
  gzipped). Verified compatible with Embind + `MODULARIZE` + `EXPORT_ES6` in
  this project's configuration — Embind attaches its exports via
  string-keyed assignment (`Module["name"] = ...`), which Closure's default
  `SIMPLE_OPTIMIZATIONS` level never renames, so no extra `extern "C"` export
  shim is needed. Re-run `npm run test:wasm:parity` after touching link flags
  to catch a regression here.

Debug builds (`./build.sh --debug`) instead use `-O0 -g -fsanitize=address
-sASSERTIONS=2` with no `--closure`, and permit the `node` environment — see
"Building" above. CI compiles the Debug target as a smoke check (not run, and
with the same curated warning set as Release).

Warnings: `-Wall -Wextra -Wpedantic -Wshadow -Wdouble-promotion
-Wimplicit-fallthrough -Wnull-dereference -Wundef -Werror` in every config.
`HEAPF32` is not in `EXPORTED_RUNTIME_METHODS` (3.1.50 rejects it as an
invalid item); the glue assigns `Module.HEAPF32` itself, and
`npm run check:wasm` fails if it ever stops.

The Release build is byte-reproducible with Emscripten 3.1.50 (independent of
checkout path), so CI runs `git diff --exit-code public/wasm/` after
`npm run build:wasm` — commit the rebuilt artefacts with any C++/CMake change.

## Notes

- Loaded asynchronously via dynamic `import()`. JS fallbacks run until WASM is ready.
- No `SharedArrayBuffer` required for this module (unlike the Rapier physics worker).
- Do not move Rapier body iteration or Filament transforms into C++ — numeric kernels only.
- The batch kernel (`computeForceFieldsBatch`) vectorizes 4 entities at a time with WASM SIMD128 (`#ifdef __wasm_simd128__`, scalar fallback
  otherwise). Positions/velocities are stored AoS (interleaved xyz per
  entity); since WASM SIMD128 has no strided-gather instruction, `loadVec3x4`/
  `storeVec3x4` deinterleave/reinterleave 4 vec3s (12 contiguous floats = 3
  `v128` words) via shuffles rather than gathering lane-by-lane. `std::pow`
  has no SIMD128 intrinsic for a runtime-variable exponent, so
  `computeForceFieldsBatch`'s falloff term is computed per-lane and folded
  back into the otherwise fully-vectorized pipeline. A non-multiple-of-4 remainder always
  falls back to the scalar kernel.
