# Map Editor

Browser-based level designer for creating `assets/maps/*.json` without writing JavaScript.

## Launch

- **Direct:** [http://localhost:5173/?editor=1](http://localhost:5173/?editor=1)
- **From menu:** “Open Map Editor” link on the level selection screen

Normal play (`/`) is unchanged when the `editor` query param is absent.

## Features

| Feature | Controls |
|---------|----------|
| Top-down / orbit camera | **Camera** button or **C** · Shift+drag pan · scroll zoom |
| Place zone stamps | Select stamp → **Place** tool → click canvas |
| Move selection | **Select** tool → pick zone(s) → drag the **gizmo** (X arm, Z arm, centre = XZ, **Alt**+centre = height) or arrow keys (Shift = faster) · one drag = one undo step |
| Multi-select | Shift+click zone list or canvas · Ctrl+click add |
| Rotate | **R** or **Rotate** button · rotation snap 15° / 45° |
| Undo / redo | **Undo** / **Redo** · Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z |
| Snap grid | **Grid snap** toggle · grid size 0.5 / 1 / 2 |
| Property inspector | Map medals/difficulty when nothing selected · zone props when one selected |
| Set spawn | **Spawn** tool → click canvas |
| Place goal + volume | **Goal** tool → click canvas (syncs `goals[]`) |
| Export JSON | **Export JSON** — downloads schema-valid file |
| Workshop ZIP | **Workshop ZIP** — JSON + referenced GLB assets (client download) |
| Save / load draft | localStorage via **Save Draft** / **Load Draft** |
| Playtest | **Playtest** — hot-loads into game loop; **M** returns to editor (restores camera + selection) |
| Playtest from here | **Playtest from here** — same, starting 2 m above the selected zone (or the last clicked point) |
| Check winnable | **Check winnable** — static checks, the no-input smoke and the greedy autopilot from `level-lab`, in a Web Worker; from the selection (Select tool) or the spawn. From the spawn, a finished route becomes the publish solution |
| Generate section | Select two ramps/boxes (start, then end), pick difficulty + seed, **Generate section** — stamps a seeded chain of grammar segments between them as one undo step (`levels/procgen/section.ts`); see [procgen](procgen.md) |
| Record solution | **Record solution** — a ranked playtest (abilities off); reaching the goal records its input track as the publish solution |
| Publish | **Publish to Cloud** — sends the map with a solution matching its current geometry (recorded, else the autopilot's); the server replays it before queueing the map for moderation; the `?map=workshop:<id>` link is copied |

## Stamps

**Built-in:** `floor`, `track`, `landing`, `jump`, `slalom`, `staircase`, `goal`

**Gameplay:** `checkpoint`, `collectible`, `grapple_anchor`

**Primitives (v2):** `box`, `ramp`, `mover`, `spinner`, boost `trigger`, and the gameplay primitives **Boost Pad** (`boost_pad`), **Teleporter** (`teleporter`, paired portals), **Magnet** (`magnet`) and **Grind Rail** (`rail`) — see [level-pipeline.md](./level-pipeline.md#primitives)

**GLB tracks:** `model` zones from `assets/tracks/*` (catalog starts with `neon_showcase`)

**Factory zones** (procedural stamps — geometry built at runtime from `src/zones/*.js`):

`storm_peak`, `stellar_forge`, `prismatic_speedway`, `space_station`, `neon_grid`

Factory stamps export as `{ type, pos }` only. Full procedural detail stays in the zone factory module.

## Architecture

| Module | Role |
|--------|------|
| `src/editor/map-document.ts` | Map state, `MapDocument` undo stack, serialize, drafts |
| `src/editor/map-commands.ts` | Command pattern mutations (place/move/delete/rotate) |
| `src/editor/snap.ts` | Grid and rotation snap helpers |
| `src/editor/map-validator.ts` | Schema validation (same rules as `validate-assets.cjs`) |
| `src/editor/stamps.ts` | Editor palette definitions |
| `src/editor/track-catalog.ts` | GLB track picker entries |
| `src/editor/editor-session.ts` | Playtest snapshot save/restore |
| `src/editor/workshop-export.ts` | Client-side workshop ZIP |
| `src/editor/camera.ts` | Top-down + orbit camera |
| `src/editor/gizmo.ts` | Translate gizmo hit-testing and snapped drag deltas |
| `src/editor/autopilot-check.ts` | Winnability check (level-lab static + smoke + greedy autopilot → ranked track) |
| `src/editor/autopilot-worker.ts` / `autopilot-client.ts` | Runs the check in a Web Worker (90 s cap) |
| `src/editor/map-editor.ts` | UI, input, preview rebuild, playtest |
| `src/levels/catalog.js` | `registerCustomLevel()` for playtest |

## Workflow

1. Place a floor + track + goal in the editor
2. Add checkpoints / collectibles / grapple anchors as needed
3. Set spawn point
4. **Export JSON** → drop into `assets/maps/` and register in `assets/manifest.json`
5. Or **Workshop ZIP** for JSON + bundled track assets
6. Run `node scripts/validate-assets.cjs` before committing

## Tests

```bash
node tests/test_map_editor.js
```

Covers undo/redo, snap helpers, checkpoint sync, schema round-trip for v2 stamps, playtest session serialization, and workshop asset path collection.

## Publishing

A map can only be published with a **solution**: an `m3i1:` ranked input track that finishes it. The server replays that track in the headless sim (the same `buildRunWorld` + `createRunSim` the game uses, see [ghost-racing.md](./ghost-racing.md)), so every published map is known to be winnable. The solution is keyed to the map's geometry (`solutionKey`: zones, spawn, goals, checkpoints, movement model); any edit to those makes it stale, while renaming or medal edits don't. The author's solution run is also the first verified entry on the map's leaderboard.

Published maps start `pending` (playable by link, not listed) until a moderator approves them — see [workshop-platform.md](./workshop-platform.md).

## Tests

`tests/test_map_editor.js` also covers the gizmo math, `solutionKey`, the gameplay stamps, and that an autopilot solution passes `verifyRun`. `tests/e2e/editor-solution.mjs` records a solution in a browser playtest of a map using all four gameplay primitives and verifies it in Node; `tests/e2e/workshop-fullstack.mjs` runs build → publish → another player's verified ranked run → a third player racing the ghosts against a local API.

## Later

Procedural brushes, a community browser tab (the listing API exists: `GET /v1/marbles/workshop`), rotate/scale gizmos, IndexedDB drafts ([library-evaluation.md](./library-evaluation.md) recommends a hand-written wrapper).
