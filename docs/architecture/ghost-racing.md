# Ranked Runs, Verified Ghosts and Ghost Racing

**Status:** Implemented — November 2026
**Epic:** [product-epic.md](./product-epic.md) (Workstreams 1–2)
**Related:** [sim.md](./sim.md) (the shared simulation), [level-pipeline.md](./level-pipeline.md) (headless harness), [workshop-platform.md](./workshop-platform.md), [map-editor.md](./map-editor.md), [backend/README.md](../../backend/README.md)

Every leaderboard entry is server-verified. A player doesn't upload a time or a position replay. They upload the **inputs** of a ranked run, and the server replays them in the headless sim. The replay's finishing step is the official time. The ghost other players race against is generated from that replay, so it can't differ from the verified run.

```
browser (ranked run)                       server
────────────────────                       ──────
buildRunWorld(level, marble, kernels) ───┐  POST /v1/marbles/runs {levelId, mapHash, marbleId, inputs, claimedSteps}
createRunSim → sim.step([input]) × N     │    → server/ghost-verifier.mjs (Node)
finish → m3i1 input track ───────────────┘       buildRunWorld + createRunSim → sim.step × N   ← the same functions
                                                 compare world fingerprint, finishing step
                                               ← { ok, steps, timeSec, mapHash, ghost: m3g1… }
race top-N verified ghosts  ◄──────────── GET /leaderboards/{levelId}?limit=N, GET /ghosts/{id}
```

## Determinism by construction

The browser and the server don't run two implementations that we hope agree. They run the **same functions**:

| Step | Function | Used by |
|---|---|---|
| Build the level | `buildHeadlessLevel` (real zone code, Filament stubbed, `Math.random` seeded) | harness, editor check, ranked run, verifier |
| Spawn the marble | `marbleBodySpec` + `createMarbleBody` (`src/sim/spawn.ts`), which `MarbleRegistry` also spawns with | live game, ranked run, verifier, harness |
| One fixed step | `sim.step` (`src/sim/`: commands → `advanceSimStep` (legacy platforms → `ZoneScope.tick` → `world.step`) → rules), built by `createRunSim` | ranked run, verifier, harness, editor autopilot; the live game steps the same `Sim` over its own world |

Browser builds use the external WASM from `@dimforge/rapier3d`; the Node verifier uses `@dimforge/rapier3d-compat` at the same pinned version. The browser/Node determinism and ranked-run tests check their parity. WebAssembly float arithmetic is deterministic, but the complete run can still depend on host math when constructing geometry.

### What a ranked run excludes

The recorded input is the only thing that may move the marble. Anything else in the game that writes to the player's physics can't be replayed by the server, so it's off or made inert:

- **Off:** abilities except the ground jump (`RANKED_ABILITY_MASK`; the jump's airborne wall launch / double jump are skipped), rivals, the physics worker (the run steps itself on the main thread), multiplayer.
- **Inert:** the game's level objects are re-bound to **read-only proxies** of the run world's bodies (`readOnlyBody` in `ranked-run.ts`). Camera, render sync, audio and HUD read them unchanged. Writes from wall rides, ricochets, power-ups, rewind and portals are dropped.
- **Kept, as recorded input:** the player's `SimCommand` per step — held movement keys, aim, the ground jump with its charge, and manual respawn (R). It comes from `game.playerCommands` (`game/input/player-commands.ts`), the same source the live game steps its sim with; there is no ranked-only copy of the input handling.
- **Rules applied by the sim:** fall respawn (y < −20), checkpoints and goals (`src/sim/sim.ts`, the only implementation; the live game runs it too). Every goal must be scored. The sim's events reach `checkGameLogic` like the live sim's, and a ranked run's completion and time are its sim's.

A run arms at the countdown's GO, so steps before GO don't count on either side. It is paused with the game. The official time is `steps / 60`.

### Inputs are quantised and engine-independent

| Field | Resolution | Why |
|---|---|---|
| Aim | 5760 units per turn (1/16°) | Whole-degree aims (editor, autopilot, authored solutions) are exact. |
| Aim → direction | `yawSinCos` (`det-trig.ts`): a Taylor series using only `+` and `*` | `Math.sin` isn't bit-specified across engines. |
| Jump charge | 1/200 | The 0.05 steps that authored solutions use stay exact. |

### Kernels

Magnets and rails call the MarblePhysics kernels (`computeForceField`, `closestPointOnSegment`, `computeSpringForce`). A run pins one `SimKernels` set when it starts: WASM once `initMarblePhysicsWasm()` settles, otherwise the JS reference. The input track records which set it used. The verifier loads the same backend; under Node, `server/wasm-kernels.mjs` loads `public/wasm/marble_physics.wasm`. The f32 WASM and f64 JS kernels agree closely but not bitwise. That's why the choice is recorded rather than assumed.

### World fingerprint

`worldFingerprint` hashes every collider in arena order: shape, pose, friction, restitution, sensor flag and body type. The browser writes it into the input track. If the verifier builds a different world, it rejects the run with `world-mismatch` instead of letting it diverge silently. One cause would be an engine whose `Math.sin` differs in the last bit while it builds level geometry. Chromium/V8 and Node/V8 match; other engines are covered by this check, not assumed.

## Formats

**Input track** `m3i1:` + base64 (`src/game/ranked/input-track.ts`):

```
'M3I1' u8 version  u8 stepHz(60)  u8 kernels(0 js, 1 wasm)  u8 len + marbleId
u32 worldHash.lo  u32 worldHash.hi  varint totalSteps  varint segmentCount
segment: varint frames, u8 flags (keys F/B/L/R, jump, respawn, yaw-changed),
         [zigzag varint yaw delta], [u8 jump charge]
```

Each segment is a run of identical steps. Jump and respawn apply on a segment's first step. A typical run is a few hundred bytes to a few KB.

**Ghost** `m3g1:` (`src/game/systems/replay-codec.ts`, unchanged): a 30 Hz position replay. The verifier generates it from the verified replay; clients never upload one. `POST /v1/marbles/ghosts` now returns 410.

**Map identity.** `mapHash` is the SHA-256 of the map definition's canonical JSON: sorted keys, and top-level `_` annotations such as `_manifestMeta` dropped. The client sends it, the verifier computes it over the server's copy, and the API rejects a mismatch with 409 (a stale map version).

## Verifier

```bash
echo '{"map": {...}, "marbleId": "classic_red", "inputs": "m3i1:...", "claimedSteps": 298, "levelId": "tutorial"}' \
  | node --experimental-strip-types --no-warnings server/ghost-verifier.mjs
node --experimental-strip-types --no-warnings server/ghost-verifier.mjs --self-test
```

The verifier writes one JSON reply: `{ ok, reason, finished, steps, timeSec, mapHash, worldHash, ghost, verifierVersion }`. A reason starts with one of:

- `bad-track`: the input track is malformed or doesn't match the request;
- `unknown-marble`;
- `no-goal`;
- `world-mismatch`;
- `did-not-finish`;
- `finished-early`: the replay finished before the track ended;
- `claimed-steps-mismatch`;
- `non-finite`.

The FastAPI backend spawns the verifier for every run and every workshop publish (`backend/storage/services/verifier.py`). It uses a timeout and a concurrency cap. If the verifier is unavailable, the run is stored as `pending` and is never ranked.

## In the game

- **Turn it on:** Settings → Cloud → **Ranked runs**, or `?ranked=1` on any level link. Submitting needs Cloud sync on, as before.
- **Launch links:** `?map=<levelId>` opens a shipped level, and `?map=workshop:<id>` opens a published map. Add `&ranked=1` for a ranked run.
- **Ghosts:** the top 3 verified runs race along (`?ghosts=N`, 0–10). They are sampled at the run's simulated time, so they line up step for step.
- **Results:** a toast shows `Verified 12.34s — #3`, `pending`, or the rejection reason. The `marbles:ranked-result` window event carries the track. `window.__marblesRanked` keeps the last run for debugging.
- **Unrankable levels:** if the game build and the run world disagree on the number of platforms, props or kinematics, the level plays unranked and says so.

## Tests

| Test | What it proves |
|---|---|
| `tests/test_ranked_runs.js` | Trig goldens and accuracy, codec round trips and rejections, fingerprint stability, live record → verify, every tampering verdict, magnet/rail runs on both kernel backends |
| `tests/levels/test_primitives.js` | Gameplay primitives on JS and WASM kernels; a headless map chaining pad → portal → magnet |
| `tests/test_map_editor.js` | The editor's autopilot solution passes `verifyRun` |
| `backend/tests/` | API behaviour against a fake verifier; `test_real_verifier.py` (opt-in) against the real one |
| `tests/e2e/ranked-run.mjs` | **Browser ↔ server:** a scripted ranked run in Chromium (real loader, frame loop, WASM kernels), replayed by the Node verifier to the same step and world fingerprint |
| `tests/e2e/editor-solution.mjs` | An editor "Record solution" playtest of a map with all four gameplay primitives verifies in Node at the same step |
| `tests/e2e/workshop-fullstack.mjs` | Against a local API: build → record → publish → a second player's verified ranked run → a third player racing both ghosts |

```bash
npm run dev &
BASE_URL=http://localhost:5173/marbles/ node --experimental-strip-types --no-warnings tests/e2e/ranked-run.mjs tutorial bumper_arena
```

Verified so far: tutorial, quantum_core, mushroom_hop, pinwheel_alley, clockwork_chaos, helix_havoc (2334 steps), storm_peak, cyber_matrix, neon_drift and bumper_arena (3162 steps, dynamic props).

## Limits

- Ranked runs drop abilities and power-ups, so a level's ranked time and its casual best are different leaderboards in practice. Only ranked runs are on the global board.
- Recorded tracks can be produced by a bot as easily as by a hand. The verifier proves a run is physically valid, not that a human played it.
- Engine coverage: Chromium is tested end to end. Firefox and Safari runs verify whenever their level build fingerprints match; when they don't, the run is rejected as `world-mismatch` rather than ranked wrongly.
- The verifier is one Node process per request (about 0.2–1 s for a typical map). A worker pool is the next step if submissions grow.
