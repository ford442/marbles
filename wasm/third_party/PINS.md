# Vendored third-party code

These libraries are used **only** by the `mesh_tools` target (`wasm/mesh_tools.cpp`
→ `public/wasm/mesh_tools.{js,wasm}`). The editor and `level:lab` lazy-load it. The
game runtime never loads it, and `marble_physics` does not link it.

They are compiled with the same float rules as the rest of `wasm/`, which are
`-ffp-contract=off` and never `-ffast-math`. They are built without our curated
`-Werror` warning set, because we don't patch upstream code for our warnings.

| Library | Version | Commit | Files vendored | License |
|---|---|---|---|---|
| [meshoptimizer](https://github.com/zeux/meshoptimizer) | v0.25 | `6daea4695c48338363b08022d2fb15deaef6ac09` | `src/*.cpp`, `src/meshoptimizer.h`, `LICENSE.md` | MIT |
| [V-HACD](https://github.com/kmammou/v-hacd) | 4.1 (header-only) | `f900e42361491f525262d4825e758845e4969897` (2025-09-18) | `include/VHACD.h`, `LICENSE` | BSD-3-Clause |

`VHACD.h` sha256: `c2b750a41bc6044457c79dc51d196b7bbe5e24bfaec72d409a065434d9651ff2`

## Updating

1. Check out the new commit upstream and copy the same files over the old ones.
   Do not edit vendored files. If a fix is needed, put it in `wasm/mesh_tools.cpp`.
2. Update the table above, including the `VHACD.h` hash.
3. Run `npm run build:wasm`, then commit `public/wasm/mesh_tools.{js,wasm}`.
4. Re-bake every map that has a `bakedCollider` (`npm run level:lab -- <map> --bake --write`).
   A new V-HACD or simplifier can produce different hulls. Baked maps stay valid until
   they are re-baked, because runtime and verifier read the baked data and never run
   these libraries. Re-baking changes the collider, so re-record the map's `solution`
   in the same change.

## Build notes

- V-HACD is built with `VHACD_DISABLE_THREADING=1`, and decomposition always uses the
  synchronous `CreateVHACD()`. The module has no pthreads, so it needs no
  `SharedArrayBuffer`, and a single thread keeps the hull output order deterministic.
- From meshoptimizer only these files are compiled: `allocator`, `indexgenerator`,
  `simplifier`, `vcacheoptimizer`, `overdrawoptimizer`, `vfetchoptimizer`. The rest
  are vendored so an update stays a plain copy.
