# The Deterministic Sim

**Status:** Phase 1 implemented — December 2026
**Code:** `src/sim/` (pure TS, no DOM), adapters in `src/game/systems/live-sim.ts`, `src/game/ranked/run-world.ts`, `src/game/headless/sim-environment.ts`, `src/game/input/player-commands.ts`
**Related:** [ghost-racing.md](./ghost-racing.md) (ranked runs + verifier), [game-loop.md](./game-loop.md) (frame order), [physics-determinism.md](./physics-determinism.md), [level-pipeline.md](./level-pipeline.md) (headless harness)

Ranked runs proved that deterministic, server-verified play works, but they did it *beside* the live game: the run mirrored movement from `frame-input.ts` and the jump from `abilities/jump.js`, spawned its marble from a copy of `MarbleRegistry`'s descriptor, and applied its own fall / checkpoint / goal rules next to `checkGameLogic`'s. `src/sim/` is the single implementation all of them now step.

```ts
const sim = createSim({ rapier, level, env, players, seed, kernels });
const events = sim.step(commandsByPlayer);   // one fixed 1/60 s step
sim.hash();                                  // bit-level state digest
const snap = sim.snapshot(); sim.restore(snap);
```

| Runtime | Builds the sim with | Steps it from |
|---|---|---|
| Live game, main-thread backend | `createLiveSim(game, level)` at level load (`game.sim`), every marble of the level a player | `sync.ts`, once per fixed step, with `game.playerCommands.next()` at the local marble's slot |
| Live game, physics-worker backend | the same `game.sim` | `sync.ts`: `applyCommands` per step, one worker drain, `completeExternalSteps(n)` |
| Ranked run (browser) | `createRunSim(runWorld, level)` | `RankedRun.step(events)`, the same `game.playerCommands.next()`, recorded |
| Verifier, daily-course generator, editor publish check | `createRunSim` | the decoded `m3i1:` track |
| Level harness (`replaySolution`, `autopilotSolve`), level lab | `createSim` over `headlessSimEnvironment` | solution segments (`solutionSegmentCommand`) |
| Party Race host | — (phase 4) | `PhysicsWorld.applyInputToMarble` → `applyMovement`, the sim's movement |

## Inputs: `SimCommand`

One command per player per fixed step (`src/sim/command.ts`):

| Field | Meaning |
|---|---|
| `keys` | Held movement keys, `KEY_FORWARD | KEY_BACK | KEY_LEFT | KEY_RIGHT` |
| `yaw` | Aim in yaw units (5760 per turn, `det-trig.ts`), so direction trig is bit-exact in every engine |
| `jump` | A ground jump released this step with this charge (0–200), or −1 |
| `respawn` | Manual respawn (R) this step |

The live game and ranked runs read the player's input through one `PlayerCommandSource` (`game/input/player-commands.ts`): held keys and aim are sampled when the step runs (only in the move camera modes; side-scroller aims along −X), the jump charge counts sim steps (0.03 per step), and a released jump or an R press waits there for the next step. The `m3i1:` input track a ranked run uploads is exactly these commands.

## Outputs: state and `SimEvent`s

`sim.step` returns what happened; the game only presents it (`GameLogicCore.presentSimEvents`):

| Event | Sim state change | Presentation (`checkGameLogic`) |
|---|---|---|
| `respawn` (`fall` / `manual`) | marble at its respawn point, at rest; goals since the respawn forgotten; `falls++` on a fall | rewind buffer + ability reset; manual: −50 points, combo reset, flash, sound (`MarbleRegistry.presentRespawn`) |
| `jump` | Δv along gravity (`jump.ts`) | jump sound, `jumpCount`, Party Race ability broadcast |
| `checkpoint` | respawn point = checkpoint + 1 m | light, particles, split time (`activateCheckpoint`) |
| `goal` | goal index scored | score, combo, sound, goal effect |
| `finish` | the player scored every goal; `finishStep` | level complete (a non-rival marble), time from the sim in ranked runs |
| `failure` | non-finite pose or step cap; `sim.failure` | logged |

Rules, in this order each step: commands (respawn → movement → jump if grounded), the environment's step, then per player: non-finite → failure; y < −20 → fall respawn; checkpoints (sphere vs box); goals (strictly inside); finish. The ground probe is a ray along gravity from the marble's centre, `radius + 0.2` long, excluding the marble's own collider and sensors (`rules.ts`); `InputSystem.isGrounded` uses the same probe for tricks and abilities.

## The environment (phase 1)

The level is still built and advanced by the caller through `SimEnvironment` (`world`, `queries`, `checkpoints`, `advance(dt)`, optional `saveState` / `restoreState` / `snapshotBlocker`):

- **Headless** (`headlessSimEnvironment`): `advanceSimStep` — legacy platforms → v2 `ZoneScope.tick` → `world.step()`. Snapshots include sim time, zone time and platform angles, and rebind every body list to the restored world by handle. A level with trigger volumes or gameplay-primitive effects refuses to snapshot, because their per-marble latches aren't sim state yet.
- **Live** (`liveSimEnvironment`): `PhysicsWorld.step()`; level behaviours still tick per frame in the game loop, so it never snapshots.

`hash()` covers the step count, the RNG, every player's rule state and every rigid body's handle, type, pose and velocities in arena order. Equal hashes on two machines mean bit-equal sims.

## The boundary

`src/sim/` must stay runnable anywhere: browser main thread, the physics worker, the relay host, Node. Two checks enforce it:

- `tsconfig.sim.json` (run by `npm run typecheck` as `typecheck:sim`) checks `src/sim/` with the ECMAScript library only — no DOM, WebWorker, WebGPU or Node types. Importing anything that touches them fails to compile.
- The ESLint override for `src/sim/**` bans imports from outside `src/sim/` (Rapier as types only: the caller passes the runtime in `SimOptions.rapier`), browser globals, `Date.now` / `new Date`, `Math.random` (use `sim.rng` / `seededRandom`), and the transcendental `Math` functions whose last bit differs between JS engines (use `det-trig.ts`).

## Behaviour changes in phase 1

- **Movement is per fixed step** in the live game (it was a per-frame impulse scaled by the frame's simulated time; the total impulse is the same). The aim is quantised to 1/16°.
- **One ground probe:** `radius + 0.2` along gravity everywhere. The live game probed `radius + 0.1`; ranked runs probed straight down. Ranked results change only for a negative-gravity marble (`anti_matter`), so `RANKED_FORMAT_VERSION` is 2.
- **A released jump needs the ground at release** (ranked runs already worked this way); the live game used to apply it whenever the charge had started on the ground. The charge counts sim steps instead of wall time.
- **Level completion** is a controllable marble scoring every goal. Previously a goal scored by any marble, rivals included, counted towards completion.
- **Checkpoints are per marble**: each marble that reaches one respawns there (the light still turns on once).
- **Party Race** movement goes through `applyMovement`, so WASD now moves networked marbles (only the arrow bits were read) and the level's movement model applies.
- **Ranked runs** take the ground jump through the jump ability (`RANKED_ABILITY_MASK`), so rebinding the jump key works there too.

Recorded level solutions and ranked replays are unchanged: all 43 manifest maps with a solution replay it through the ranked sim to the same final pose bits for `classic_red`, `classic_green` and `anti_matter`, and every committed solution still passes.

## Next phases

1. ✅ Movement, jump, spawn, respawn, checkpoints, goals (this document).
2. Level behaviours (movers, triggers, gameplay primitives) built and stepped by the sim; trigger latches become snapshot state.
3. Abilities as sim commands (track format `M3I2`, still accepting `M3I1`).
4. The physics worker and the Party Race relay host step the sim.
5. Abilities in ranked runs; the read-only proxy layer goes away.
