# Marbles Storage API

> **Not required for local play.** The Marbles 3D browser game runs fully client-side. This service is optional cloud sync when `VITE_MARBLES_API_URL` is set in the game.

FastAPI service for **Marbles 3D**: cloud campaign sync, **server-verified runs and leaderboards**, the community **workshop** (publish + moderation) and **seasons**. Persists to Google Cloud Storage (GCS) in production, or to process memory for local development and tests.

Every leaderboard entry is server-verified: the client submits the run's input track, and the API replays it in a headless physics sim (`server/ghost-verifier.mjs`, a Node CLI) before it can be ranked. The ghost players race against is the position replay that sim generates, never a client upload.

Legacy routes for the archived music/sequencer product (`/api/songs`, `/api/samples`, etc.) remain available when `ENABLE_LEGACY_MUSIC_API=1` (default). For marbles-only deploys, set `ENABLE_LEGACY_MUSIC_API=0`.

## Quick start

Local, no GCP (memory storage; data is lost on restart):

```bash
cd backend
pip install -r requirements.txt

export MARBLES_STORAGE=memory          # the default when GCP_BUCKET_NAME is unset
export ENABLE_LEGACY_MUSIC_API=0
export MARBLES_ADMIN_TOKEN=dev-admin   # enables /v1/marbles/admin/*
export MARBLES_CORS_ORIGINS=http://localhost:5173

uvicorn storage.main:app --host 0.0.0.0 --port 7860 --reload
```

Production (GCS):

```bash
export GCP_BUCKET_NAME=your-bucket
# Optional: export GCP_CREDENTIALS='{"type":"service_account",...}'  (omit for ADC / gcloud auth)
uvicorn storage.main:app --host 0.0.0.0 --port 7860
```

Startup prints which storage was selected (`--- STORAGE: memory ... ---` or `--- STORAGE: gcs bucket=... ---`). OpenAPI docs: http://localhost:7860/docs

Run submission and workshop publish also need the **ghost verifier** on the API host (see [Verifier](#verifier)). Without it, runs are stored as `pending` and publishing returns 503.

## Tests

From the repo root (no GCP, no Node: tests use `MemoryStorage` and a Python fake verifier, `backend/tests/fake_verifier.py`):

```bash
pip install -r backend/requirements.txt pytest httpx
python -m pytest backend/tests tests/test_marbles_api.py -q
```

CI runs the same command (`backend-tests` job in `.github/workflows/debug_build.yml`). An opt-in contract test against the real Node verifier (needs Node 22 + `npm ci`): `MARBLES_TEST_REAL_VERIFIER=1 python -m pytest backend/tests/test_real_verifier.py -q`.

## Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `MARBLES_STORAGE` | `gcs` if `GCP_BUCKET_NAME` is set, else `memory` | Storage backend: `gcs` or `memory` |
| `GCP_BUCKET_NAME` | — | GCS bucket (required for `gcs`) |
| `GCP_CREDENTIALS` | — | Service account JSON string; omit for ADC / local gcloud auth |
| `MARBLES_CORS_ORIGINS` | — | Comma-separated extra CORS origins |
| `MARBLES_ADMIN_TOKEN` | — | Shared secret for `X-Admin-Token`; admin routes return 503 while unset |
| `MARBLES_VERIFIER_CMD` | `node --experimental-strip-types --no-warnings <repo>/server/ghost-verifier.mjs` | Verifier command (shell-split with `shlex`) |
| `MARBLES_VERIFIER_TIMEOUT_S` | `30` | Per-run verifier timeout; the process group is killed on timeout |
| `MARBLES_VERIFIER_CONCURRENCY` | `2` | Concurrent verifier processes per API process |
| `MARBLES_DAILY_SALT` | — | Secret salt for the daily course seed (`HMAC-SHA256(salt, "marbles-daily/<date>")`); `/v1/marbles/daily` returns 503 while unset |
| `MARBLES_GENERATOR_CMD` | `node --experimental-strip-types --no-warnings <repo>/server/generate-course.mjs` | Course generator command (stdin JSON → stdout JSON) |
| `MARBLES_GENERATOR_TIMEOUT_S` | `120` | Generator timeout per daily course |
| `MARBLES_RUN_MAX_BYTES` | `65536` | Max `inputs` (m3i1 track) size |
| `MARBLES_WORKSHOP_MAX_BYTES` | `2097152` | Max `mapJson` size |
| `MARBLES_GHOST_MAX_BYTES` | `163840` | Max client-supplied `m3g1:` replay size (verifier ghosts are bounded by the format instead) |
| `MARBLES_REPORT_FLAG_THRESHOLD` | `3` | Distinct reports that send an approved map back to the queue as `flagged` |
| `MARBLES_TRUST_PROXY` | `0` | Number of trusted reverse proxies; `0` ignores `X-Forwarded-For`, `1` uses its last entry, `N` the N-th from the right |
| `MARBLES_SHARE_BASE_URL` | — | Game URL for workshop share links (`<base>?map=workshop:<id>`); default is the API's `/v1/marbles/workshop/<id>` |
| `MARBLES_RATE_PUBLISH_DEVICE` | `5/day` | Workshop publish limit per device token |
| `MARBLES_RATE_PUBLISH_IP` | `20/day` | Workshop publish limit per client IP |
| `MARBLES_RATE_RUN_DEVICE` | `60/hour` | Run submit limit per device token |
| `MARBLES_RATE_RUN_IP` | `240/hour` | Run submit limit per client IP |
| `MARBLES_RATE_REPORT_DEVICE` | `10/hour` | Report limit per device token |
| `MARBLES_RATE_REPORT_IP` | `30/hour` | Report limit per client IP |
| `MARBLES_ASSETS_DIR` | `<repo>/assets` | Where `manifest.json`, `maps/` and the map schema are read from |
| `MARBLES_MAP_SCHEMA_PATH` / `MARBLES_ZONE_HANDLERS_PATH` | `<repo>/assets/schemas/...` | Map validation inputs (`services/map_validation.py`) |
| `ENABLE_LEGACY_MUSIC_API` | `1` | `1` = include archived music routes (need GCS + `python-multipart`); `0` = marbles only |

Rate specs are `<count>/<period>` with period `second`, `minute`, `hour`, `day` (or `s`/`m`/`h`/`d`, optionally with a multiplier: `100/30s`); `off` disables a limit. Invalid values fail at startup.

## Marbles API (`/v1/marbles`)

Player routes require `Authorization: Bearer <device-uuid>`; admin routes require `X-Admin-Token`.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/v1/marbles/progress/{userId}` | Fetch campaign save blob |
| `PUT` | `/v1/marbles/progress/{userId}` | Merge and store campaign progress |
| `POST` | `/v1/marbles/runs` | Submit a run for verification (rate-limited: `run`) |
| `GET` | `/v1/marbles/runs/{runId}` | The submitting device's view of its run (poll a `pending` run) |
| `GET` | `/v1/marbles/leaderboards/{levelId}?limit=10` | Verified runs, best per player (`limit` 1–50) |
| `GET` | `/v1/marbles/ghosts/{ghostId}` | Verifier-generated `m3g1:` ghost for a verified run |
| `POST` | `/v1/marbles/ghosts` | **410 Gone** — client-uploaded ghosts are unverifiable; use `POST /runs` |
| `POST` | `/v1/marbles/workshop` | Publish a map with a verified solution (rate-limited: `publish`) |
| `GET` | `/v1/marbles/workshop?sort=recent&limit=20&cursor=` | Approved maps, metadata only (`limit` 1–50) |
| `GET` | `/v1/marbles/workshop/{mapId}` | Map record incl. `mapJson` (pending / approved / flagged) |
| `POST` | `/v1/marbles/workshop/{mapId}/report` | Report a map (rate-limited: `report`) |
| `GET` | `/v1/marbles/seasons` | All seasons, newest first |
| `GET` | `/v1/marbles/seasons/current` | The active season (404 when none) |
| `GET` | `/v1/marbles/seasons/{seasonId}/standings?limit=100` | Season standings (`limit` 1–500) |
| `GET` | `/v1/marbles/admin/moderation?status=pending\|flagged` | Moderation queue (omit `status` for both), with recent reports |
| `POST` | `/v1/marbles/admin/moderation/{mapId}` | `{action: approve\|reject\|remove, note?}` |
| `POST` | `/v1/marbles/admin/runs/reverify` | Re-verify pending runs; optional body `{limit?: 1–200 (20), runIds?: [...]}` |
| `PUT` | `/v1/marbles/admin/seasons/{seasonId}` | Create/update a season |

Level ids are manifest ids (`tutorial`, from `assets/manifest.json`) or `workshop:<mapId>`.

### Runs

`POST /v1/marbles/runs`

```json
{"levelId": "tutorial", "mapHash": "<64 hex>", "marbleId": "classic_red",
 "inputs": "m3i1:<base64>", "claimedSteps": 1234, "displayName": "optional"}
```

1. Cheap checks first, before any process is spawned: `inputs` size (413), `m3i1:` prefix and base64 (400), marble id in the manifest (400), level exists (404) and has a finish (400).
2. The map is resolved server-side (manifest file, or the stored workshop `mapJson`) and the verifier replays the track.
3. If the verifier's `mapHash` differs from the submitted one the client raced a stale version of the map: **409**, nothing stored (`detail.mapHash` is the current hash).
4. The run is stored as a `RunRecord` with status `verified`, `rejected` (verifier `reason` passed through, e.g. `did-not-finish: ...`, `claimed-steps-mismatch: ...`, `world-mismatch: ...`) or `pending` (verifier unavailable: crashed, timed out, unparsable output; reason `verifier-unavailable`; HTTP **202**). Pending runs are never ranked until an admin re-verifies them.

Response: `{runId, status, timeSec, steps, rank, reason, ghostId, personalBest}`. `steps`/`timeSec` are the verifier's, not the claim (null while pending). `rank` is the run's leaderboard position when it is the player's best, else null.

Leaderboards hold verified runs only, the best run per player (fewest steps, then earliest submission). Entries: `{rank, runId, ghostId, playerKey, displayName, timeSec, steps, marbleId, submittedAt}`. Device tokens are never exposed or stored in new records; `playerKey` is a 16-hex SHA-256 of the token.

Re-verification uses the run's stored input track and original `submittedAt`. A run whose map changed since submission is rejected with `map-hash-mismatch`. The batch runs `MARBLES_VERIFIER_CONCURRENCY` at a time and stops early (`stoppedEarly`) when a whole wave is still unavailable.

### Workshop

`POST /v1/marbles/workshop`

```json
{"mapJson": "<map JSON string>", "solution": {"marbleId": "classic_red", "inputs": "m3i1:...", "claimedSteps": 900},
 "title": "optional", "description": "optional", "tags": ["optional"], "displayName": "optional author name"}
```

Size cap (413), JSON (400), `assets/schemas/map-schema.json` via `map_errors()` (422 with `detail.errors`), the map must have a goal (422), then the solution is verified: it must finish (422 with the verifier `reason`). If the verifier is unavailable the response is **503** and nothing is stored. On success (201) the map is stored with status `pending` plus a moderation queue item, and the verified solution becomes the author's first ranked run on `workshop:<id>`. `mapJson` is stored exactly as sent. Response: `{id, levelId, status, shareUrl, verifiedTimeSec, verifiedSteps, mapHash, runId}`; players racing the map send that `mapHash`.

### Moderation lifecycle

| Status | Meaning | Listed | Playable by link |
|--------|---------|--------|------------------|
| `pending` | Just published, in the queue | no | yes |
| `approved` | Approved by a moderator | yes | yes |
| `flagged` | Approved map that reached `MARBLES_REPORT_FLAG_THRESHOLD` distinct reports; back in the queue | no | yes |
| `rejected` | Rejected from the queue | no | no (404) |
| `removed` | Taken down | no | no (404) |

Transitions (`POST /admin/moderation/{mapId}`; anything else is 409): `approve` from pending / flagged / rejected / removed; `reject` from pending / flagged; `remove` from pending / approved / flagged / rejected. Every action appends `{action, fromStatus, toStatus, note, at}` to the record's `moderation` history and removes the queue item. Approving resets the open report count, so a re-approved map needs N new reporters to be flagged again. Leaderboards and ghosts of rejected/removed maps return 404 as well.

Reports: `POST /workshop/{mapId}/report` `{reason: spam|broken|offensive|other, note?}` — one per player per map (409 on a repeat), accepted for pending/approved/flagged maps.

### Daily course

`GET /daily` and `GET /daily/{YYYY-MM-DD}` return `{date, mapId, levelId, title, difficulty, mapHash, verifiedTimeSec, verifiedSteps, shareUrl}` for the UTC day's generated course (see `models_marbles.DailyCourseResponse`). The first request generates and verifies the course once (`services/daily.py`), stores it as an approved, unlisted workshop map and serves it as `workshop:<mapId>` with its own leaderboard; a failed generation is retried after 60 s. Future days are refused. Design: `docs/architecture/procgen.md`.

### Seasons

`PUT /admin/seasons/{id}` (`id` matches `^[a-z0-9][a-z0-9_-]{0,63}$`):

```json
{"name": "Season 1", "startsAt": "2026-12-01T00:00:00Z", "endsAt": "2027-01-01T00:00:00Z", "levelIds": ["tutorial", "workshop:<id>"]}
```

Timestamps must carry a timezone; every playlist level must exist. `status` (`upcoming|active|ended`) is derived from the window when read. Standings: for each player and each playlist level, their best verified run submitted inside `[startsAt, endsAt)`; ranked by levels finished (desc), total steps (asc), then whoever completed their set first.

## Rate limits

An in-process token bucket (`storage/ratelimit.py`) per route class, keyed by device token **and** client IP: a request takes a token from both buckets or neither, and every request counts, including rejected ones. Exceeding a limit returns **429** with `Retry-After` (seconds). `X-Forwarded-For` is only used with `MARBLES_TRUST_PROXY`.

The limiter is **per process**: N API instances allow N× the limit and a restart refills every bucket. A multi-instance deploy needs a shared store (e.g. Redis) behind `TokenBucketLimiter.acquire`. The same applies to `INDEX_LOCK`, which serialises leaderboard/index read-modify-writes within one process only.

## Verifier

Run submission and workshop publish spawn `server/ghost-verifier.mjs`, so the API host needs **Node 22** and a **repo checkout with `npm ci`** (the verifier imports the game's physics/level code from `src/`, and Rapier from `node_modules`). The API already reads `assets/` from the checkout for map validation and manifest levels.

Protocol: one JSON object on stdin, one JSON object on stdout, exit 0 for any verdict (including rejections).

- Request: `{"map": {...}, "levelId": "tutorial", "marbleId": "classic_red", "inputs": "m3i1:...", "claimedSteps": 1234}` (`claimedSteps` optional)
- Response: `{"ok", "reason", "finished", "steps", "timeSec", "mapHash", "ghost": "m3g1:..."|null, "verifierVersion", "worldHash"}`

A non-zero exit, a timeout (process group killed) or stdout that is not a valid response object counts as "verifier unavailable". Stray log lines before the final JSON line are tolerated.

## Storage layout

All keys go through the `Storage` interface (`storage/stores.py`: `GCSStorage`, `MemoryStorage`). Records are pydantic models (`storage/models_marbles.py`) written with `model_dump(mode="json")`.

```
marbles/progress/{userId}.json                        campaign save
marbles/runs/{runId}.json                             RunRecord (every status; keeps the input track)
marbles/runs-pending/{runId}.json                     marker for runs awaiting re-verification
marbles/ghosts/{ghostId}.txt                          verifier-generated m3g1: ghost
marbles/ghosts/{ghostId}.meta.json                    GhostRecord
marbles/boards/{levelId}.json                         LeaderboardRecord: best verified run per player, sorted
marbles/ledgers/{levelId}.json                        RunLedger: every verified run (season standings)
marbles/workshop/maps/{mapId}.json                    WorkshopMapRecord (incl. mapJson, moderation history)
marbles/workshop/index/approved.json                  WorkshopIndex: listing rows of approved maps
marbles/workshop/moderation/{mapId}.json              ModerationItem (only while queued)
marbles/workshop/reports/{mapId}/{reporterKey}.json   Report
marbles/seasons/{seasonId}.json                       SeasonRecord
```

Legacy objects are ignored: `marbles/leaderboards/*.json` (unverified client-ghost boards), `marbles/ghosts/*.meta.json` without a `runId`, and `marbles/workshop/{id}.json` (unmoderated pre-queue publishes). The per-level ledger grows with every verified run; at very large volumes standings should move to a database.

## Client integration

Set in the game `.env`:

```
VITE_MARBLES_API_URL=http://localhost:7860
```

Cloud sync is **opt-in** in game Settings → Cloud. Offline play is unaffected.

## Legacy music API

When `ENABLE_LEGACY_MUSIC_API=1`, these archived surfaces are mounted (they need GCS and `python-multipart`; they import lazily, so a marbles-only deploy never loads them):

- `/api/songs`, `/api/samples`, `/api/music`, `/api/shaders`
- `/api/admin/*`, `/api/storage/files`

They are not used by the Marbles 3D Filament game runtime.
