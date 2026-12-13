# Procedural course generator

`src/levels/procgen/` turns a `(seed, difficulty)` pair into a **plain v2 map JSON** whose `solution` has been
driven by the headless autopilot. The output uses only the existing primitives (`ramp`, `box`, `mover`,
`spinner`, `trigger`, `boost_pad`, `rail`, `magnet`), so ranked runs, the workshop, the verifier and the editor
need no new runtime code path.

```bash
npm run level:gen -- --seed 42 --difficulty 3          # writes generated/gen_d3_s42.json
npm run level:lab -- generated/gen_d3_s42.json         # static + smoke + solution replay
```

In the browser: `?map=gen:3:42` plays a locally generated (unranked) course. `?map=daily` (or `daily:YYYY-MM-DD`)
fetches the server's daily course and opens it as `workshop:<id>`.

## Modules (all pure TS, no DOM; Node, the editor worker and the server import them)

| File | Role |
|---|---|
| `rng.ts` | `createRng` (sfc32, cyrb128-hashed seed), `deriveSeed`. **Never `Math.random`.** |
| `trig.ts` | table-free `sinCos`, and `r2` (round to 0.01). No `Math.sin/cos/atan2/hypot/pow/**` in procgen (`tests/test_procgen.js` greps for them) |
| `plan.ts` | grammar: difficulty weights → ordered `SegmentSpec[]` |
| `segments.ts` | the nine emitters: straight, turn (banked), drop, halfpipe, gap, rail, magnet lift, mover gauntlet, branch/merge |
| `constraints.ts` | max slope, min landing, gap ≤ jump envelope for the reference marble, per-tier tables |
| `layout.ts` | walks the specs with a cursor, rejects self-intersections, lifts the course clear of the kill plane, assembles the map |
| `validate.ts` | static + smoke + autopilot over every route variant and driving style; repair loop; `finalizeMap` records the `solution`, medals and par |
| `section.ts` | editor "Generate section" (below) |
| `daily.ts` | date + salt → seed / difficulty / map id |

### Determinism

Every number is produced with `+ − × ÷ sqrt` and the table-free trig, then rounded to 0.01, and the JSON is written
by one canonical formatter. The same seed therefore gives byte-identical JSON in Node and Chromium
(`npm run test:e2e:procgen`, needs `CHROMIUM_PATH` or a Playwright-installed Chromium). The 40 layout digests in
`tests/fixtures/procgen-layout.json` pin the grammar: if you change an emitter on purpose, re-record with
`node --experimental-strip-types --no-warnings tests/test_procgen.js --update`.

### Validation loop

1. `courseConstraintProblems` (grammar constraints) and the level-lab static + reachability-smoke checks.
2. The autopilot drives every route variant (primary lane and each branch's risky lane) in three styles
   (record 1.0×, careful 0.8×, bold 1.12×). After a failure the next segment is driven from its own entry, so one
   pass finds every bad segment.
3. Only the failing segments are repaired (re-seed → lower tier → plain straight) and the course is laid out again.
   At most `MAX_REPAIRS = 3` passes.
4. A course whose style-normalised times differ by more than `MAX_PAR_SPREAD` is rejected (par variance); callers move
   on to another seed (`generateAccepted` re-derives `retry<k>` seeds).
5. `finalizeMap` stores the recorded `solution`, medals derived from its time, and `parTime`.

Generated maps do **not** set `movementModel` (it makes a recorded solution diverge on replay).

Tests: `tests/test_procgen.js` (RNG, trig, grammar, schema, pinned layouts), `tests/levels/test_procgen.js` (200 seeds
× 5 difficulties on worker threads; set `PROCGEN_SEEDS` for a quicker run), `tests/levels/test_procgen_repair.js`
(a sabotaged magnet proves only the failing segment is replaced), `tests/test_procgen_section.js`.

## Daily course (server)

`GET /v1/marbles/daily` and `/daily/<YYYY-MM-DD>`. The seed is `HMAC-SHA256(MARBLES_DAILY_SALT, "marbles-daily/<date>")`
(first 4 bytes, big-endian) and the difficulty follows the weekday (Sun 5, Mon 2, Tue 2, Wed 3, Thu 3, Fri 4, Sat 4).
The first request for a day runs `server/generate-course.mjs` (the generator, then a replay of the solution under ranked
rules, reseeding until both pass), verifies the track with the ghost verifier exactly like a workshop publish, and stores
an `approved`, unlisted workshop map. After that it is an ordinary workshop map with its own leaderboard.
**The client never generates ranked dailies itself**: `?map=daily` only asks the server. Without the salt a course can't
be predicted before its day. Configuration: `MARBLES_DAILY_SALT`, `MARBLES_GENERATOR_CMD`, `MARBLES_GENERATOR_TIMEOUT_S`
(see `backend/README.md`).

## Editor: Generate section

Select two track zones with the Select tool (ramps or boxes; the first is where the section starts, the second where it
must land), pick a difficulty and seed, press **Generate section**. `generateSection` keeps one heading (the 15° multiple
nearest the line to B), places straight/drop/half-pipe/gap/rail/magnet/gauntlet segments while at least 16 m remain, then
closes with one ramp that lands exactly on B. It is a single undo step. The anchors are a ramp's `to` (start) / `from`
(end) and a box's top-face centre. Impossible requests (anchors < 16 m apart, B too far below or above A) are reported
instead of producing a broken section. Use **Check winnable** from the first anchor to drive the result.
