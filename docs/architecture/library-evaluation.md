# ADR: Library Evaluation — fflate, zod, idb-keyval

**Status:** Accepted — November 2026 (measured 2026-11-28 against commit `973f1d1`); no library added  
**Epic:** [product-epic.md](./product-epic.md) (runtime constraint; Workstreams 1–2)  
**Related:** [language-strategy.md](./language-strategy.md), [level-pipeline.md](./level-pipeline.md#one-rule-set), [workshop-platform.md](./workshop-platform.md), [map-editor.md](./map-editor.md), `scripts/bundle-budget.json`

## Context

Three needs each came with a candidate library:

| Need | Candidate | Native / hand-rolled alternative |
|---|---|---|
| Smaller map JSON, ghost and input-track payloads (uploads, share links, drafts) | `fflate` | `CompressionStream` / `DecompressionStream` (`'deflate-raw'`, `'gzip'`) |
| Runtime validation shared with the AJV schemas | `zod` | `map-schema.json` + ajv (CI, editor) + generated TS types |
| Offline map drafts in IndexedDB (PWA, `src/pwa/`) | `idb-keyval` | A hand-written IndexedDB get/set/del/keys wrapper |

These facts decide most of the outcome:

- **Runtime rule.** The game bundle's runtime dependencies are Filament and Rapier only; tooling and the server may grow ([product-epic.md](./product-epic.md#runtime-constraint-non-negotiable)). There is one precedent for a library that ships to browsers: ajv. It is a devDependency that lives only in the lazy editor chunk, and `bundle-budget.json` forbids it in the entry chunk.
- **Entry chunk headroom.** The entry chunk is 2700.1 KB against a 2710 KB budget (`check-bundle-budget.mjs` counts minified bytes / 1000), which leaves about 9.9 KB.
- **Where each payload's code lives.** Three modules sit in the entry chunk:
  - `ghost-replay.ts`, imported statically by `main.js`;
  - `cloud-client.ts`, imported statically by `main.js`;
  - the localStorage "Community Levels" store `workshop-store.js`, reached through `init/level-menu.ts`.

  Three sit in the lazy editor chunk: drafts (`map-document.ts`), the workshop ZIP writer and reader (`workshop-export.ts`), and the ajv validator (`map-validator.ts`).
- **Formats today.**
  - **Ghosts** use the M3G1 binary format: 20 B per 30 Hz frame, made of int32 position deltas and int16 quaternion deltas. They are shared uncompressed as `m3g1:` plus base64. The server's `validate_replay_blob` reads that header and caps the string at 163,840 B.
  - **Drafts** are one pretty-printed JSON string under one localStorage key, written synchronously.
  - **Workshop ZIPs** are STORE-only, and `parseWorkshopZip` rejects deflated entries.
  - **Imported workshop ZIPs** have their GLBs inlined as base64 `data:` URLs in the map JSON that `workshop-store.js` writes to localStorage.
- **One rule set.** `assets/schemas/map-schema.json` (draft-07) is the single source:
  - ajv compiles it in CI and in the editor;
  - Python `jsonschema` validates it on the server;
  - `gen-schema-types.mjs` turns it into TS types;
  - the game loader runs only `structuralErrors()`, without ajv.

  The schema dispatches `definitions.zone` on `type` with `allOf` and `if`/`then`/`else`.

**Method.**
- **Versions.** The current version of each package was installed in a scratch directory.
- **Bundle sizes.** Each option is a minimal, realistic usage. Each was bundled with esbuild 0.28.2 using `--bundle --minify --format=esm --platform=browser` and target `chrome107,edge107,firefox104,safari16`, which is Vite 7's default. Sizes are reported minified and gzip -9.
- **Compression.** Measured on Node v22.23.5: the median of 100 timed calls after 5 warmups, with every output checked by a round trip.
- **Real ghosts.** Two inputs were recorded in the headless harness by replaying the committed `solution` of `quantum_core` (15.8 s) and of `bumper_arena` (52.7 s, the longest solution).
- **Repeatability.** Byte sizes are deterministic and were reproduced from the scripts below. Sub-millisecond timings moved by about ±0.2 ms between 100-run medians.

See [How to re-run](#how-to-re-run).

## fflate 0.8.3

| Option (minimal usage) | Min B | Gzip B | Would replace | Chunk | Risk |
|---|---:|---:|---|---|---|
| `deflateSync` + `inflateSync` (+ `strToU8`/`strFromU8`) | 9,371 | 4,652 | Nothing (new: compressed share strings, drafts, uploads) | Entry (ghost share/upload) and editor (drafts, publish) | Breaks the runtime rule in the entry chunk, and takes about 95% of its 9.9 KB headroom |
| `inflateSync` only (open a share link) | 4,373 | 2,241 | — | Entry | Same rule |
| `gzipSync` + `gunzipSync` | 10,383 | 5,094 | — | Entry / editor | Same rule |
| `zipSync` + `unzipSync` (level 6) | 12,712 | 6,194 | `buildZip` / `parseWorkshopZip` (2,195 / 989 B today) | Editor | Adds 10.5 KB minified over the current STORE-only writer |
| **Native** `CompressionStream` / `DecompressionStream` wrapper | **380** | **237** | — | Any | Async only, with no level option. Supported from Chrome 80 (`deflate-raw` from 103), Firefox 113 and Safari 16.4 (MDN BCD 8.1.11). Vite's default target is older (Firefox 104, Safari 16), so feature-detect |

Compressed size in bytes, with the share of the input in brackets. Base64url output is ⌈4n/3⌉ characters.

| Input | Raw B | fflate L1 | fflate L6 | fflate L9 | native `deflate-raw` | native `gzip` |
|---|---:|---:|---:|---:|---:|---:|
| `quantum_core.json` (as committed) | 22,350 | 2,080 (9.3%) | 1,645 (7.4%) | 1,632 (7.3%) | **1,609 (7.2%)** | 1,627 (7.3%) |
| `quantum_core.json` minified | 16,234 | 1,864 (11.5%) | 1,515 (9.3%) | 1,505 (9.3%) | **1,487 (9.2%)** | 1,505 (9.3%) |
| `neon_pulse_matrix.json` (largest map) | 34,731 | 2,566 (7.4%) | 1,907 (5.5%) | 1,872 (5.4%) | **1,863 (5.4%)** | 1,881 (5.4%) |
| `neon_pulse_matrix.json` minified | 26,051 | 2,383 (9.1%) | 1,791 (6.9%) | 1,755 (6.7%) | **1,725 (6.6%)** | 1,743 (6.7%) |
| Input track, 10k segments, binary 3 B/seg | 30,000 | 20,896 (69.7%) | 20,900 (69.7%) | 20,900 (69.7%) | **19,340 (64.5%)** | 19,358 (64.5%) |
| Same track as `solution` JSON | 550,283 | 65,608 (11.9%) | 41,707 (7.6%) | **41,036 (7.5%)** | 42,361 (7.7%) | 42,379 (7.7%) |
| Real ghost `quantum_core` (M3G1) | 9,502 | 5,386 (56.7%) | 5,260 (55.4%) | 5,236 (55.1%) | **5,040 (53.0%)** | 5,058 (53.2%) |
| Real ghost `bumper_arena` (M3G1) | 31,642 | 9,927 (31.4%) | 9,513 (30.1%) | 9,482 (30.0%) | **9,202 (29.1%)** | 9,220 (29.1%) |

Median time in ms, shown as pack / unpack:

| Input | fflate L9 (sync) | native `deflate-raw` (async) |
|---|---:|---:|
| `quantum_core.json` | 0.45 / 0.07 | 0.35 / 0.24 |
| `neon_pulse_matrix.json` | 0.51 / 0.09 | 0.33 / 0.22 |
| Input track, binary (30 KB) | 0.87 / 0.37 | 0.80 / 0.29 |
| Input track, JSON (550 KB) | 15.23 / 1.46 | 7.87 / 1.86 |
| Ghost `bumper_arena` | 1.90 / 0.21 | 0.92 / 0.23 |

Findings:

- **Native output is the smallest.** Native `deflate-raw` gives the smallest output on 7 of the 8 inputs. fflate L9 wins only on the 550 KB JSON track, by 3%.
- **Native in Node is plain zlib.** Node's native output is byte-identical to `node:zlib` at its default level (5,040 B on the `quantum_core` ghost). `node:zlib` at level 9 is a further 5.7–6.8% smaller on map JSON. That level is available to tooling and the server, not to browsers.
- **gzip vs deflate-raw.** `gzip` costs exactly 18 B more than `deflate-raw` on every input.
- **Share strings shrink most.** The `quantum_core` ghost share string goes from 12,677 to 6,725 characters, and the `bumper_arena` one from 42,197 to 12,275. Both new figures are a 5-character prefix plus base64url.
- **The random input track barely compresses.** Its entropy floor is (log₂30 + 5 + log₂36) / 24 = 62.8% of the binary, and native reaches 64.5%. The same track as compressed JSON (42 KB) is still larger than the uncompressed binary (30 KB). The encoding decides the size, not the compressor.
- **Speed does not separate them; sync vs async does.**
  - Every call takes 2 ms or less, except on the 550 KB JSON track.
  - fflate is synchronous; the native API returns a Promise.
  - These functions are synchronous today: `encodeReplayString` / `decodeReplayString`, `saveDraft` / `loadDraft` and `parseWorkshopZip`.
  - The boundaries where compression would happen are already async: clipboard, `fetch`, IndexedDB, file download, and `importWorkshopPackage`.

## zod 4.6.7

| Option (minimal usage) | Min B | Gzip B | Would replace | Chunk | Risk |
|---|---:|---:|---|---|---|
| `z.fromJSONSchema(map-schema.json)` + `safeParse` | 158,584 | 44,817 | ajv in `map-validator.ts` | Editor | **Throws on the committed schema** (see the fidelity table). Marked "semi-experimental" (added in 4.2.0). The result is untyped |
| ajv 8.20.0 runtime compile of `map-schema.json` (today) | 138,866 | 42,285 | — | Editor (CI runs it in Node) | — |
| ajv standalone (validator precompiled at build time) | 167,130 | 15,448 | The ajv compiler in the editor chunk | Editor | Needs a build step; ships generated code |
| *`map-schema.json` alone (already counted in the three rows above)* | 14,239 | 3,968 | | | |
| Hand-written zod schema for the workshop `manifest.json` (13 fields) | 86,842 | 25,569 | A JSON Schema plus validator for the manifest | Editor; entry if the workshop loader uses it | A second schema that the Python server cannot read. The classic API always bundles the JSON Schema exporter (`to-json-schema` plus its processors, 15.0 KB minified) even when it is unused |
| Same schema, `zod/mini` | 18,646 | 6,376 | Same | Same | The same second-schema problem |
| Same schema, ajv runtime compile | 125,502 | 38,741 | — | Editor | — |
| Generated TS types (`json-schema-to-typescript`) | 0 | 0 | — | — | — |

Fidelity test: all 49 `assets/maps/*.json` files plus 16 targeted invalid mutations. ajv rejects all 16. A spinner mutation was skipped because no map contains a spinner.

| Path | Result |
|---|---|
| `z.fromJSONSchema` on the committed schema | Throws `Conditional schemas (if/then/else) are not supported`. The conditional it rejects is the zone dispatch. |
| The same, after the `gen-schema-types.mjs` `anyOf` rewrite | Loads and accepts 49/49 maps. It also accepts **4 invalid maps** that ajv rejects: a box with an extra property, a box missing `size`, a box with `rot: {yaw}`, and a trigger with `do: {}`. Each one falls through to the open `stampZone`. |
| The same, after `anyOf` plus a `stampZone.type` pattern that excludes the five primitive names | Agrees with ajv on all 65 cases, but only because the committed schema was edited to suit zod. |
| `z.toJSONSchema` (zod → draft-07) of that zod schema | 20,869 B, against 15,579 B for the committed schema (both minified). It has no `if`/`then`/`else`, and ajv agrees with it on all 65 cases. This direction makes zod code the source and `map-schema.json` a build artifact. |
| Static types | `fromJSONSchema` returns `ZodType` with output type `unknown`, so the types would still come from `json-schema-to-typescript`. |
| Throughput, 9,800 map validations | ajv 258 ms (26 µs per map). zod 3,337 ms (12.9× slower). `z.compile` 1,283 ms (5.0× slower). Over five runs the ratios ranged 11–14× and 4–6×. |

## idb-keyval 6.3.0

| Option (get / set / del / keys) | Min B | Gzip B | Would replace | Chunk | Risk |
|---|---:|---:|---|---|---|
| `idb-keyval` | 1,109 | 561 | localStorage `saveDraft` / `loadDraft` (`map-document.ts`); later `workshop-store.js` and ghost storage | Editor (drafts); entry (community levels, ghosts) | Breaks the runtime rule in the entry chunk. `createStore` opens the database without a version number, so a second object store in the same database is never created (`NotFoundError`, verified) |
| Hand-written wrapper (one versioned database; source in [How to re-run](#how-to-re-run)) | 746 | 430 | Same | Same | About 25 lines of our own code to test |

Parity was checked on fake-indexeddb 6.2.8. Both implementations gave identical results for:

- a string round trip;
- a 1 MiB `Uint8Array` round trip, stored by structured clone with no base64;
- listing keys;
- deleting a key;
- reading a missing key, which returns `undefined`.

The hand-written wrapper also drops its cached connection on `onclose`, as idb-keyval does for Safari.

Why use IndexedDB at all? Drafts alone don't need it: the largest map is 34.7 KB. It pays off where localStorage breaks down:

- **Binary values.** Workshop ZIPs (e.g. the 25 MB cap in workshop-platform.md), GLBs, and ghosts can be stored without the 33% base64 overhead.
- **Async writes.** They don't block the main thread.
- **Service worker access.** `public/sw.js` can read IndexedDB; Web Storage does not exist in service workers.

## Decision

| Library | Decision | Use instead |
|---|---|---|
| `fflate` | **Reject** for the entry chunk, the editor chunk and tooling | `CompressionStream` / `DecompressionStream`: `'deflate-raw'` for share strings, drafts and ZIP entries, and `'gzip'` for HTTP bodies. Tooling and the server already have zlib built in (`node:zlib`, Python `zlib`). |
| `zod` | **Reject** for client and tooling | Keep the one rule set: `map-schema.json` feeds ajv (CI, editor), `jsonschema` (server), `gen-schema-types.mjs` (types) and `structuralErrors()` (game). New boundary shapes, such as the workshop `manifest.json`, become schemas in `assets/schemas/`. |
| `idb-keyval` | **Reject** | One hand-written IndexedDB module (about 25 lines, 430 B gzip), shared by the editor and entry chunks. |

Reasons:

- **fflate.**
  - Native output is equal or smaller on 7 of 8 real inputs, at 237 B gzip instead of 2.2–6.2 KB.
  - Native needs no dependency, so the runtime rule holds and the entry-chunk headroom is untouched.
  - fflate's remaining advantages are a sync API and level control. No call site needs either, because every place that would compress is already async.
- **zod.**
  - zod cannot share the single source of truth.
  - Importing with `fromJSONSchema` fails on the committed schema. The only lossless workaround rewrites the schema to suit zod. Even then the result has no types, validates 11–14× slower than ajv, and makes a slightly larger chunk.
  - Exporting with `toJSONSchema` would move the rule set into zod code and generate the JSON the server reads. That is a second schema in all but name, and it adds no capability.
  - Hand-written zod for small shapes is plainly a second schema.
- **idb-keyval.**
  - The 131 B gzip difference is noise.
  - The deciding factor is the runtime rule. The stores that most need IndexedDB are in the entry chunk: community levels with inlined GLBs, and ghosts. The rule forbids the dependency there.
  - Keeping all stores in one database is also something `createStore` cannot do.
  - The ajv precedent would let the editor chunk alone use idb-keyval, but keeping two implementations of the same 25 lines makes no sense.

Client runtime dependencies stay Filament + Rapier. Nothing is added to `package.json`.

## Consequences

- **Positive:**
  - No new dependencies, and the entry chunk is unchanged.
  - Compressed payloads are 5–9% of the map JSON size and 29–53% of the real ghosts, for about 0.4 KB of minified code.
  - The one rule set is unchanged.
- **Negative:**
  - Compression and IndexedDB are async, so the APIs that become compressed or persistent need `async` signatures.
  - Browsers expose no compression level. If storage cost matters, the server can recompress with zlib level 9.
  - The IndexedDB wrapper and a deflating ZIP path become our own code to test.
- **Follow-ups (not done here):**
  1. **Ghost share strings.**
     - Compress only at the share/upload boundary, and keep M3G1 in local storage so `loadPlayback` stays sync.
     - Give compressed strings a new prefix and keep decoding `m3g1:`.
     - Emit `m3g1:` when `CompressionStream` is missing.
     - `validate_replay_blob` must inflate (`zlib.decompressobj(-15)`), with a cap on decompressed size, before it reads the header.
  2. **Workshop ZIP.**
     - `buildZip` writes method-8 (deflate) entries via `'deflate-raw'`.
     - `parseWorkshopZip` accepts them, which makes it async. Its caller, `importWorkshopPackage`, is already async.
     - Python's `zipfile` reads deflate natively.
  3. **Input tracks and the ghost codec.**
     - Ship input tracks as binary, not compressed JSON.
     - Revisit the codec before reaching for a compressor. Zigzag-varint deltas alone shrink the M3G1 ghosts from 9,502 to 5,137 B (`quantum_core`) and from 31,642 to 13,118 B (`bumper_arena`).
     - For comparison, native deflate gives 5,040 / 9,202 B, and varint followed by deflate gives 4,717 / 8,144 B.
  4. **IndexedDB module.**
     - Use one versioned database with named stores: `drafts` first, then `workshop` and `ghosts`.
     - On first open, migrate the `marbles3d_map_editor_draft` and `marbles3d_workshop_levels` localStorage keys.
     - `sw.js` can read the same stores for offline use and background sync.
  5. **Editor chunk.** If its size ever matters, ajv standalone cuts the validator from 42.3 KB to 15.4 KB gzip, while the minified size grows from 139 KB to 167 KB. That is a separate decision.
- **Review triggers:**
  - A synchronous compression need appears in a hot path.
  - A supported browser lacks `DecompressionStream`.
  - `map-schema.json` drops its conditionals and zod's import returns typed output.
  - A need for IndexedDB indexes or cursors beyond key-value.

## How to re-run

The measurements used this environment (2026-11-28, Linux x86-64 container):

- Node v22.23.5, npm 10.9.9
- esbuild 0.28.2
- fflate 0.8.3, zod 4.6.7, idb-keyval 6.3.0
- ajv 8.20.0 (the repo's devDependency version)
- fake-indexeddb 6.2.8
- MDN `@mdn/browser-compat-data` 8.1.11 for browser support

Measurements ran against a read-only export of commit `973f1d1`. Timings are from Node (V8); byte sizes don't depend on the machine.

```bash
MARBLES=/path/to/marbles                      # a checkout with `npm install` done (Rapier for the harness)
D=$(mktemp -d) && cd "$D"
mkdir repo && git -C "$MARBLES" archive 973f1d1 | tar -x -C repo && ln -s "$MARBLES/node_modules" repo/node_modules
export REPO="$D/repo"                         # every script reads the repo through $REPO
echo '{ "name": "libeval", "private": true, "type": "module" }' > package.json
npm install --save-exact fflate@0.8.3 zod@4.6.7 idb-keyval@6.3.0 esbuild@0.28.2 ajv@8.20.0 fake-indexeddb@6.2.8
# save the six scripts below into $D, then:
node sizes.mjs                                                                       # bundle sizes → sizes.json, out/*.meta.json
node --experimental-strip-types --no-warnings ghosts.mjs quantum_core bumper_arena   # real ghosts → gen/
node compress.mjs                                                                    # ratios + medians → compress.json (RUNS=100)
node varint.mjs                                                                      # ghost codec side check
node zod.mjs                                                                         # fromJSONSchema / toJSONSchema fidelity + throughput
node idb.mjs                                                                         # idb-keyval vs hand-written parity (after sizes.mjs)
```

The esbuild call in `sizes.mjs` is equivalent to `esbuild <entry> --bundle --minify --format=esm --platform=browser --target=chrome107,edge107,firefox104,safari16 --legal-comments=none`. Gzip is `zlib.gzipSync(code, { level: 9 })`.

<details>
<summary><code>sizes.mjs</code>: bundle sizes; also holds the hand-written IndexedDB wrapper (`IDB`)</summary>

```js
// Bundle sizes: write one minimal-usage entry per option, bundle each with esbuild
// (minify, ESM, browser, Vite 7's default target), print minified and gzip -9 bytes.
import fs from 'node:fs';
import zlib from 'node:zlib';
import Ajv from 'ajv';
import standaloneCode from 'ajv/dist/standalone/index.js';
import * as esbuild from 'esbuild';

const REPO = process.env.REPO ?? '/home/user/marbles';
const SCHEMA = `${REPO}/assets/schemas/map-schema.json`;
const TARGET = ['chrome107', 'edge107', 'firefox104', 'safari16']; // Vite 7 'baseline-widely-available'
const ISO = String.raw`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$`;
// workshop manifest.json (workshop-platform.md section 2) as a JSON Schema; the zod entries below restate it.
const META = { type: 'object', additionalProperties: false,
    required: ['schemaVersion', 'id', 'title', 'authorId', 'createdAt', 'updatedAt', 'gameVersion'],
    properties: { schemaVersion: { const: 1 }, id: { type: 'string', pattern: '^[0-9a-f-]{36}$' },
        title: { type: 'string', minLength: 1, maxLength: 80 }, description: { type: 'string', maxLength: 500 },
        authorId: { type: 'string', minLength: 1 }, authorDisplayName: { type: 'string', maxLength: 40 },
        createdAt: { type: 'string', pattern: ISO }, updatedAt: { type: 'string', pattern: ISO },
        gameVersion: { type: 'string', pattern: String.raw`^\d+\.\d+\.\d+$` }, thumbnailUrl: { type: 'string', pattern: '^https://' },
        tags: { type: 'array', maxItems: 8, items: { type: 'string', maxLength: 24 } },
        contentRating: { enum: ['everyone', 'teen', 'mature'] }, sourceEditor: { type: 'string' } } };
const IDB = `const DB = 'marbles3d', STORE = 'drafts'; let dbp;
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
function db() {
    if (!dbp) {
        const open = indexedDB.open(DB, 1);
        open.onupgradeneeded = () => open.result.createObjectStore(STORE);
        dbp = req(open);
        dbp.then((d) => { d.onclose = () => { dbp = undefined; }; }, () => { dbp = undefined; });
    }
    return dbp;
}
const run = (mode, fn) => db().then((d) => new Promise((res, rej) => {
    const tx = d.transaction(STORE, mode); const r = fn(tx.objectStore(STORE));
    tx.oncomplete = () => res(r.result); tx.onerror = tx.onabort = () => rej(tx.error);
}));
export const saveDraft = (id, v) => run('readwrite', (s) => s.put(v, 'draft:' + id)).then(() => undefined);
export const loadDraft = (id) => run('readonly', (s) => s.get('draft:' + id));
export const deleteDraft = (id) => run('readwrite', (s) => s.delete('draft:' + id)).then(() => undefined);
export const listDrafts = () => run('readonly', (s) => s.getAllKeys(IDBKeyRange.bound('draft:', 'draft:\\uffff')));`;

const ENTRIES = {
    'fflate-deflate': `import { deflateSync, inflateSync, strToU8, strFromU8 } from 'fflate';
export const packJson = (json, level = 9) => deflateSync(strToU8(json), { level });
export const unpackJson = (bytes) => strFromU8(inflateSync(bytes));`,
    'fflate-inflate-only': `import { inflateSync, strFromU8 } from 'fflate';
export const unpackJson = (bytes) => strFromU8(inflateSync(bytes));`,
    'fflate-gzip': `import { gzipSync, gunzipSync, strToU8, strFromU8 } from 'fflate';
export const packJson = (json) => gzipSync(strToU8(json)); export const unpackJson = (b) => strFromU8(gunzipSync(b));`,
    'fflate-zip': `import { zipSync, unzipSync } from 'fflate';
export const buildZip = (files) => zipSync(Object.fromEntries(files.map((f) => [f.name, f.data])), { level: 6 });
export const parseZip = (bytes) => Object.entries(unzipSync(bytes)).map(([name, data]) => ({ name, data }));`,
    'native-compression': `const pipe = async (bytes, s) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(s)).arrayBuffer());
export const packBytes = (b, format = 'deflate-raw') => pipe(b, new CompressionStream(format));
export const unpackBytes = (b, format = 'deflate-raw') => pipe(b, new DecompressionStream(format));
export const packJson = (json, format) => packBytes(new TextEncoder().encode(json), format);
export const unpackJson = async (b, format) => new TextDecoder().decode(await unpackBytes(b, format));`,
    'current-store-zip': `export { buildZip, parseWorkshopZip } from '${REPO}/src/editor/workshop-export.ts';`,
    'map-schema-json-only': `import s from '${SCHEMA}'; export default s;`,
    'ajv-map-schema': `import Ajv from 'ajv'; import mapSchema from '${SCHEMA}';
const v = new Ajv({ allErrors: true, strict: false }).compile(mapSchema);
export const validateMap = (m) => (v(m) ? [] : v.errors);`,
    'ajv-standalone-map-schema': `import v from './map-validate-standalone.mjs';
export const validateMap = (m) => (v(m) ? [] : v.errors);`,
    'zod-fromJSONSchema-map-schema': `import * as z from 'zod'; import mapSchema from '${SCHEMA}';
const M = z.fromJSONSchema(mapSchema); export const validateMap = (m) => M.safeParse(m);`,
    'ajv-manifest': `import Ajv from 'ajv'; const v = new Ajv({ allErrors: true, strict: false }).compile(${JSON.stringify(META)});
export const parseMeta = (x) => (v(x) ? { success: true, data: x } : { success: false, error: v.errors });`,
    'zod-manifest': String.raw`import * as z from 'zod'; const iso = /${ISO}/;
const M = z.strictObject({ schemaVersion: z.literal(1), id: z.string().regex(/^[0-9a-f-]{36}$/),
    title: z.string().min(1).max(80), description: z.string().max(500).optional(),
    authorId: z.string().min(1), authorDisplayName: z.string().max(40).optional(),
    createdAt: z.string().regex(iso), updatedAt: z.string().regex(iso), gameVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
    thumbnailUrl: z.string().regex(/^https:\/\//).optional(), tags: z.array(z.string().max(24)).max(8).optional(),
    contentRating: z.enum(['everyone', 'teen', 'mature']).optional(), sourceEditor: z.string().optional() });
export const parseMeta = (x) => M.safeParse(x);`,
    'zod-mini-manifest': String.raw`import * as z from 'zod/mini'; const iso = /${ISO}/;
const M = z.strictObject({ schemaVersion: z.literal(1), id: z.string().check(z.regex(/^[0-9a-f-]{36}$/)),
    title: z.string().check(z.minLength(1), z.maxLength(80)), description: z.optional(z.string().check(z.maxLength(500))),
    authorId: z.string().check(z.minLength(1)), authorDisplayName: z.optional(z.string().check(z.maxLength(40))),
    createdAt: z.string().check(z.regex(iso)), updatedAt: z.string().check(z.regex(iso)),
    gameVersion: z.string().check(z.regex(/^\d+\.\d+\.\d+$/)), thumbnailUrl: z.optional(z.string().check(z.regex(/^https:\/\//))),
    tags: z.optional(z.array(z.string().check(z.maxLength(24))).check(z.maxLength(8))),
    contentRating: z.optional(z.enum(['everyone', 'teen', 'mature'])), sourceEditor: z.optional(z.string()) });
export const parseMeta = (x) => z.safeParse(M, x);`,
    'idb-keyval': `import { get, set, del, keys } from 'idb-keyval';
export const saveDraft = (id, v) => set('draft:' + id, v); export const loadDraft = (id) => get('draft:' + id);
export const deleteDraft = (id) => del('draft:' + id);
export const listDrafts = async () => (await keys()).filter((k) => String(k).startsWith('draft:'));`,
    'idb-handwritten': IDB,
};

fs.mkdirSync('entries', { recursive: true });
fs.mkdirSync('out', { recursive: true });
const ajv = new Ajv({ allErrors: true, strict: false, code: { source: true, esm: true } });
fs.writeFileSync('entries/map-validate-standalone.mjs', standaloneCode(ajv, ajv.compile(JSON.parse(fs.readFileSync(SCHEMA, 'utf8')))));
const rows = [];
for (const [name, src] of Object.entries(ENTRIES)) {
    fs.writeFileSync(`entries/${name}.js`, src);
    const { metafile } = await esbuild.build({ entryPoints: [`entries/${name}.js`], outfile: `out/${name}.js`, bundle: true,
        minify: true, format: 'esm', platform: 'browser', target: TARGET, legalComments: 'none', logLevel: 'error', metafile: true });
    fs.writeFileSync(`out/${name}.meta.json`, JSON.stringify(metafile)); // per-module bytesInOutput
    const code = fs.readFileSync(`out/${name}.js`);
    rows.push({ name, minBytes: code.length, gzipBytes: zlib.gzipSync(code, { level: 9 }).length });
}
fs.writeFileSync('sizes.json', JSON.stringify({ node: process.version, esbuild: esbuild.version, target: TARGET, rows }, null, 2));
console.log(`node ${process.version}, esbuild ${esbuild.version}, target ${TARGET.join(',')}`);
for (const r of rows) console.log(r.name.padEnd(30), String(r.minBytes).padStart(7), 'B min', String(r.gzipBytes).padStart(7), 'B gzip');
```

</details>

<details>
<summary><code>ghosts.mjs</code>: records the two real ghosts through the headless harness</summary>

```js
// Real ghosts: replay a map's committed `solution` in the headless harness (real zone
// code + Rapier), sample the marble at 30 Hz, encode with the repo's replay-codec (M3G1).
// node --experimental-strip-types --no-warnings ghosts.mjs quantum_core bumper_arena
import fs from 'node:fs';
const REPO = process.env.REPO ?? '/home/user/marbles';
const { mapToRuntimeLevel } = await import(`${REPO}/src/levels/map-normalize.js`);
const { buildHeadlessLevel } = await import(`${REPO}/src/game/headless/headless-level.js`);
const { replaySolution } = await import(`${REPO}/src/game/headless/level-checks.js`);
const { encodeReplayBinary, encodeReplayString } = await import(`${REPO}/src/game/systems/replay-codec.ts`);
fs.mkdirSync('gen', { recursive: true });
for (const id of process.argv.slice(2)) {
    const map = JSON.parse(fs.readFileSync(`${REPO}/assets/maps/${id}.json`, 'utf8'));
    const level = mapToRuntimeLevel(map, 'json');
    const game = await buildHeadlessLevel(level);
    const frames = []; let step = 0;
    const worldStep = game.world.step.bind(game.world);
    game.world.step = (...a) => {
        const r = worldStep(...a);
        const rb = game.playerMarble?.rigidBody;
        if (rb && ++step % 2 === 0) { // 60 Hz physics -> REPLAY_HZ 30
            const p = rb.translation(); const q = rb.rotation();
            frames.push({ t: frames.length / 30, x: p.x, y: p.y, z: p.z, qx: q.x, qy: q.y, qz: q.z, qw: q.w });
        }
        return r;
    };
    const res = replaySolution(game, level);
    const bin = encodeReplayBinary(frames, map.id);
    fs.writeFileSync(`gen/ghost-${id}.bin`, bin);
    console.log(JSON.stringify({ id, reached: res.reached, sec: +res.timeSec.toFixed(2), frames: frames.length,
        bytes: bin.length, shareStringChars: encodeReplayString(frames, map.id).length }));
}
```

</details>

<details>
<summary><code>compress.mjs</code>: compression ratio and time</summary>

```js
// Compression ratio + time: fflate deflateSync (levels 1/6/9) vs native
// CompressionStream('deflate-raw' | 'gzip'); node:zlib level 9 as a reference.
// Median of RUNS (default 100) timed calls after 5 warmups; round-trip checked.
import fs from 'node:fs';
import zlib from 'node:zlib';
import { deflateSync, inflateSync } from 'fflate';

const REPO = process.env.REPO ?? '/home/user/marbles';
const MAPS = `${REPO}/assets/maps`;
const RUNS = Number(process.env.RUNS ?? 100);
const largest = fs.readdirSync(MAPS).filter((f) => f.endsWith('.json'))
    .sort((a, b) => fs.statSync(`${MAPS}/${b}`).size - fs.statSync(`${MAPS}/${a}`).size)[0];
// Synthetic ghost input track: 10,000 segments of random small integers (frames 1-30,
// key bitmask 0-31, yaw step 0-35 = 10 degrees), 3 bytes each; also as `solution` JSON.
let seed = 0x5eed; // mulberry32
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const KEYS = ['forward', 'back', 'left', 'right', 'jump'];
const track = new Uint8Array(30000); const segs = [];
for (let i = 0; i < 10000; i++) {
    const frames = 1 + Math.floor(rnd() * 30), mask = Math.floor(rnd() * 32), yaw = Math.floor(rnd() * 36);
    track.set([frames, mask, yaw], i * 3);
    segs.push({ frames, keys: KEYS.filter((_, b) => mask & (1 << b)), yawDeg: yaw * 10 });
}
const enc = (s) => new TextEncoder().encode(s);
const file = (f) => fs.readFileSync(`${MAPS}/${f}`);
const mini = (f) => enc(JSON.stringify(JSON.parse(file(f).toString())));
const inputs = [
    ['quantum_core.json', file('quantum_core.json')], ['quantum_core.json minified', mini('quantum_core.json')],
    [`${largest} (largest)`, file(largest)], [`${largest} minified`, mini(largest)],
    ['input track 10k seg, binary', track], ['input track 10k seg, solution JSON', enc(JSON.stringify({ inputs: segs }))],
    ['ghost quantum_core (M3G1)', fs.readFileSync('gen/ghost-quantum_core.bin')],
    ['ghost bumper_arena (M3G1)', fs.readFileSync('gen/ghost-bumper_arena.bin')],
];
const pipe = async (b, s) => new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(s)).arrayBuffer());
const METHODS = [
    ['fflate L1', (b) => deflateSync(b, { level: 1 }), inflateSync],
    ['fflate L6', (b) => deflateSync(b, { level: 6 }), inflateSync],
    ['fflate L9', (b) => deflateSync(b, { level: 9 }), inflateSync],
    ['native deflate-raw', (b) => pipe(b, new CompressionStream('deflate-raw')), (c) => pipe(c, new DecompressionStream('deflate-raw'))],
    ['native gzip', (b) => pipe(b, new CompressionStream('gzip')), (c) => pipe(c, new DecompressionStream('gzip'))],
    ['ref node:zlib L9', (b) => zlib.deflateRawSync(b, { level: 9 }), (c) => zlib.inflateRawSync(c)],
];
async function median(fn) {
    for (let i = 0; i < 5; i++) await fn();
    const t = [];
    for (let i = 0; i < RUNS; i++) { const s = performance.now(); await fn(); t.push(performance.now() - s); }
    return +t.sort((a, b) => a - b)[t.length >> 1].toFixed(2);
}
const results = [];
console.log(`node ${process.version}, fflate 0.8.3, median of ${RUNS}`);
for (const [input, data] of inputs) {
    console.log(`\n${input}: ${data.length} B`);
    for (const [method, pack, unpack] of METHODS) {
        const packed = await pack(data);
        if (!Buffer.from(await unpack(packed)).equals(Buffer.from(data))) throw new Error(`round trip: ${method} ${input}`);
        const r = { input, inBytes: data.length, method, outBytes: packed.length, pct: +(100 * packed.length / data.length).toFixed(1),
            b64urlChars: Buffer.from(packed).toString('base64url').length,
            packMs: await median(() => pack(data)), unpackMs: await median(() => unpack(packed)) };
        results.push(r);
        console.log(`  ${method.padEnd(19)} ${String(r.outBytes).padStart(6)} B ${String(r.pct).padStart(5)}%  b64url ${String(r.b64urlChars).padStart(6)}  pack ${r.packMs} ms  unpack ${r.unpackMs} ms`);
    }
}
fs.writeFileSync('compress.json', JSON.stringify({ node: process.version, runs: RUNS, results }, null, 2));
```

</details>

<details>
<summary><code>varint.mjs</code>: ghost codec side check</summary>

```js
// Side check: re-lay the M3G1 ghost deltas as zigzag varints (no compressor) vs deflate-raw.
import fs from 'node:fs';
import zlib from 'node:zlib';
for (const id of ['quantum_core', 'bumper_arena']) {
    const b = fs.readFileSync(`gen/ghost-${id}.bin`); const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let o = 6 + b[5] + 4; const out = [...b.subarray(0, o)]; // header: magic, version, id, frameCount, duration
    const put = (n) => { let u = ((n << 1) ^ (n >> 31)) >>> 0; while (u > 0x7f) { out.push((u & 0x7f) | 0x80); u >>>= 7; } out.push(u); };
    while (o < b.length) { for (let j = 0; j < 3; j++, o += 4) put(v.getInt32(o, true)); for (let j = 0; j < 4; j++, o += 2) put(v.getInt16(o, true)); }
    const vb = Uint8Array.from(out);
    console.log(JSON.stringify({ id, m3g1: b.length, varint: vb.length, m3g1DeflateRaw: zlib.deflateRawSync(b).length, varintDeflateRaw: zlib.deflateRawSync(vb).length }));
}
```

</details>

<details>
<summary><code>zod.mjs</code>: zod / ajv fidelity, throughput, reverse direction</summary>

```js
// Can zod share assets/schemas/map-schema.json? Every assets/maps/*.json plus 16 invalid
// mutations through ajv (reference = CI/editor) and z.fromJSONSchema on (a) the committed
// schema, (b) the gen-schema-types.mjs anyOf rewrite, (c) anyOf + a stampZone.type pattern
// excluding primitive names. Then throughput, and the reverse direction (z.toJSONSchema).
import fs from 'node:fs';
import Ajv from 'ajv';
import * as z from 'zod';

const REPO = process.env.REPO ?? '/home/user/marbles';
const schema = JSON.parse(fs.readFileSync(`${REPO}/assets/schemas/map-schema.json`, 'utf8'));
const PRIMS = ['box', 'ramp', 'mover', 'spinner', 'trigger'];
const anyOf = (s) => { s = structuredClone(s); s.definitions.zone = { anyOf: s.definitions.zone.allOf.map((b) => ({ $ref: (b.then ?? b.else).$ref })) }; return s; };
const exclusive = (s) => { s = anyOf(s); s.definitions.stampZone.properties.type.pattern = `^(?!(${PRIMS.join('|')})$)[a-z0-9_]+$`; return s; };

const dir = `${REPO}/assets/maps`;
const maps = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => ({ name: f, data: JSON.parse(fs.readFileSync(`${dir}/${f}`, 'utf8')) }));
const has = (t) => maps.find((m) => m.data.zones.some((zn) => zn.type === t));
const zone = (m, t) => m.zones.find((zn) => zn.type === t);
const stamp = (m) => m.zones.find((zn) => !PRIMS.includes(zn.type));
const qc = maps.find((m) => m.name === 'quantum_core.json');
const mutations = [
    ['missing id', qc, (m) => { delete m.id; }], ['id pattern', qc, (m) => { m.id = 'Bad-ID'; }],
    ['schemaVersion 3', qc, (m) => { m.schemaVersion = 3; }], ['version "1.0"', qc, (m) => { m.version = '1.0'; }],
    ['spawn [1,2]', qc, (m) => { m.spawn = [1, 2]; }],
    ['box extra prop', has('box'), (m) => { zone(m, 'box').foo = 1; }], ['box missing size', has('box'), (m) => { delete zone(m, 'box').size; }],
    ['box friction 5', has('box'), (m) => { zone(m, 'box').friction = 5; }], ['box rot {yaw}', has('box'), (m) => { zone(m, 'box').rot = { yaw: 10 }; }],
    ['ramp missing width', has('ramp'), (m) => { delete zone(m, 'ramp').width; }],
    ['mover ease "bounce"', has('mover'), (m) => { zone(m, 'mover').ease = 'bounce'; }], ['mover missing path', has('mover'), (m) => { delete zone(m, 'mover').path; }],
    ['spinner axis "w"', has('spinner'), (m) => { zone(m, 'spinner').axis = 'w'; }], ['trigger do {}', has('trigger'), (m) => { zone(m, 'trigger').do = {}; }],
    ['zone without type', qc, (m) => { delete m.zones[0].type; }], ['stamp type "Bad Type"', qc, (m) => { stamp(m).type = 'Bad Type'; }],
    ['stamp missing pos', qc, (m) => { delete stamp(m).pos; }],
].filter(([, src]) => src).map(([label, src, fn]) => { const data = structuredClone(src.data); fn(data); return { name: `${label} (${src.name})`, data }; });

const ajvV = new Ajv({ allErrors: true, strict: false }).compile(schema);
const cases = [...maps, ...mutations];
const out = { zod: '4.6.7', maps: maps.length, mutations: mutations.length,
    mutationsAjvAccepts: mutations.filter((c) => ajvV(c.data)).map((c) => c.name), variants: {} };
for (const [name, s] of Object.entries({ committed: schema, anyOfRewrite: anyOf(schema), anyOfExclusive: exclusive(schema) })) {
    let zs;
    try { zs = z.fromJSONSchema(s); } catch (err) { out.variants[name] = { throws: err.message }; continue; }
    out.variants[name] = { mapsAccepted: maps.filter((c) => zs.safeParse(c.data).success).length,
        disagreeWithAjv: cases.filter((c) => zs.safeParse(c.data).success !== ajvV(c.data)).map((c) => c.name) };
}
const zs = z.fromJSONSchema(exclusive(schema));
const N = 200, t = (fn) => { const s = performance.now(); for (let i = 0; i < N; i++) for (const m of maps) fn(m.data); return +(performance.now() - s).toFixed(0); };
const zc = z.compile(zs);
out.throughput = { validations: N * maps.length, ajvMs: t(ajvV), zodMs: t((d) => zs.safeParse(d)), zodCompiledMs: t((d) => zc.safeParse(d)) };
const back = z.toJSONSchema(zs, { target: 'draft-7' });
const backV = new Ajv({ allErrors: true, strict: false }).compile(back);
out.toJSONSchema = { bytes: JSON.stringify(back).length, committedBytes: JSON.stringify(schema).length,
    hasIfThenElse: JSON.stringify(back).includes('"if"'), disagreeWithAjv: cases.filter((c) => backV(c.data) !== ajvV(c.data)).map((c) => c.name) };
console.log(JSON.stringify(out, null, 2));
```

</details>

<details>
<summary><code>idb.mjs</code>: IndexedDB parity and the one-store-per-database check</summary>

```js
// idb-keyval vs the hand-written wrapper on fake-indexeddb: same results? (run sizes.mjs first)
import 'fake-indexeddb/auto';
import { createStore, set } from 'idb-keyval';
const bytes = new Uint8Array(1 << 20).map((_, i) => i & 0xff);
for (const name of ['idb-keyval', 'idb-handwritten']) {
    const api = await import(`./entries/${name}.js`);
    await api.saveDraft('a', '{"id":"my_map"}'); await api.saveDraft('b', bytes);
    const a = await api.loadDraft('a'), b = await api.loadDraft('b'), listed = await api.listDrafts();
    await api.deleteDraft('a');
    console.log(name, JSON.stringify({ string: a === '{"id":"my_map"}', bytes1MiB: b instanceof Uint8Array && b[4097] === bytes[4097],
        listed, afterDelete: await api.listDrafts(), missingIsUndefined: (await api.loadDraft('zzz')) === undefined }));
}
// idb-keyval createStore(): a second object store in the same database?
await set('a', 1, createStore('marbles3d-kv', 'drafts'));
try { await set('b', 2, createStore('marbles3d-kv', 'ghosts')); console.log('second store, same DB: ok'); }
catch (err) { console.log('second store, same DB:', err.name, err.message); }
```

</details>
