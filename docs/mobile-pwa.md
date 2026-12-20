# Mobile & PWA

Play Marbles 3D on phones and tablets with touch controls, mobile graphics presets, and optional PWA install.

## Touch controls

| Zone | Action |
|------|--------|
| Left joystick | Move (maps to WASD / arrow keys) |
| Right buttons | Jump (primary), Boost (secondary) |
| Right half of screen | Drag to look; pinch to zoom follow distance |

Remap in **Settings → Controls**:

- Touch on/off (Auto / Always / Off)
- Joystick left or right
- Swap Jump / Boost positions
- Touch camera sensitivity and invert Y

Touch overlays appear automatically on mobile (`enabled: auto`) or when forced on in settings.

## Mobile graphics preset

On first launch on a phone/tablet, the game applies:

| Setting | Low-tier device | Mid mobile |
|---------|-----------------|------------|
| Quality | `low` | `medium` |
| Target FPS | 30 | 30 |
| SSAO | off | off |
| Bloom | 20% | 35% |
| Render scale | 85% | 100% |
| Performance mode | auto governor | auto governor |

Low-tier = `deviceMemory ≤ 3` or `hardwareConcurrency ≤ 4`.

The auto quality governor further disables SSR, motion blur, and volumetrics under load.

## Safe area & orientation

- CSS `env(safe-area-inset-*)` pads HUD and touch controls for notched devices.
- Manifest requests `orientation: landscape`.
- Portrait mode shows a non-blocking hint to rotate — gameplay still works in portrait.

## PWA install

### Requirements

Production host must send cross-origin isolation headers (required for Rapier SharedArrayBuffer):

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Vite dev/preview already set these in `vite.config.js`.

### Service worker (`sw/sw.js`, built by `vite-plugin-pwa`)

The worker uses Workbox `injectManifest`; `vite.config.js` wires it and
`scripts/pwa/vite-plugin-marbles-pwa.mjs` decides what goes where. Registration
and the update prompt are in `src/pwa/` (`register-sw.ts`, `update-prompt.ts`).
There is no service worker in `npm run dev`.

#### Tiers

| Tier | What | How it is cached |
|---|---|---|
| **Shell** | `index.html`, entry chunk and its static imports, Filament, Rapier (glue + wasm, workers), `marble_physics`, `baked_color.filmat`, the asset manifest, marble/sound definitions, `packs.json` | Precached on install (Workbox, revisioned). ~9.5 MB / ~127 files |
| **Level packs** | One per campaign chapter: its maps, environments, track models; plus the shared lazily loaded game chunks ("common") | Cached the first time a level uses them, or all at once from **Settings → Offline → Download** (`src/pwa/offline-packs.ts`) |
| **Editor** | Editor chunks and autopilot worker, `mesh_tools`, schemas | Never precached; cached after first use |

Tiers come from `scripts/pwa/tiers.mjs` (pure, tested by `tests/test_pwa_tiers.js`).
The build writes `dist/packs.json` (pack contents, and `all`: every URL the build
serves), `dist/precache-report.json` (exactly what Workbox precaches) and
`dist/precache-tiers.json`. `AssetRegistry` still reads every map JSON at boot
(~0.8 MB), so a map is runtime-cached as soon as the menu loads; a pack adds the
heavy files (environments, tracks, chunks).

#### Caching rules

- **Hashed files are immutable.** Everything under `assets/` has a content hash in its name:
  Vite's chunks, and every runtime asset (`maps/x.json` → `assets/maps/x.1a2b3c4d.json`;
  `computeAssetHashes`). `src/assets/asset-hash.ts` maps logical → hashed paths from the
  `__ASSET_HASHES__` table compiled into the entry; dev and Node use plain names. Cache-first, no
  background refetch. Use `resolveAssetUrl` / `resolveAssetModelPath` for new fetches of `assets/` files.
- **Updates need no version bump.** Workbox removes precache entries that left the manifest;
  on activate the worker also drops runtime-cached assets that `packs.json` `all` no longer lists,
  and the old `marbles3d-v*` caches. A new build installs in the background and the player gets an
  "update available" toast (or Settings → Offline → *Restart to update*).
- **Network-first, cache fallback:** cloud backend reads (`/v1/marbles/...`).
- `index.html` navigations are served from the precache for any URL in scope.
- Background Sync and periodic leaderboard refresh are unchanged (below).

#### Budgets

`npm run build && npm run check:precache` (CI, next to the bundle budget) checks
`scripts/precache-budget.json`: total/JS/file count of the precache, per-pack and
shared-chunk size, nothing level- or editor-specific in the shell. Measured before
tiering on `5b340f9`: 298 files, 24.8 MB (14.5 MB JS).

#### Version and deploy

The build writes `dist/version.json` (`MARBLES_COMMIT` → `GITHUB_SHA` → `git rev-parse HEAD`) and
compiles the commit into the app (`__BUILD_COMMIT__`); Settings → Offline shows the running and the
live commit. `.github/workflows/deploy.yml` deploys `main` after CI is green, from the `production`
GitHub Environment (secret `DEPLOY_TOKEN`, variables `DEPLOY_URL`, optional `DEPLOY_TARGET`), then runs
`scripts/verify-deploy.mjs`: live commit matches, and COOP/COEP are present on the HTML, service worker,
physics worker script and wasm. The host must send the headers: `public/_headers` (Netlify/Cloudflare)
and `public/.htaccess` (Apache) are shipped; for nginx:

```nginx
add_header Cross-Origin-Opener-Policy same-origin always;
add_header Cross-Origin-Embedder-Policy require-corp always;
location /assets/ { add_header Cache-Control "public, max-age=31536000, immutable"; add_header Cross-Origin-Opener-Policy same-origin always; add_header Cross-Origin-Embedder-Policy require-corp always; }
location ~ ^/(index\.html|sw\.js|packs\.json)$ { add_header Cache-Control no-cache; add_header Cross-Origin-Opener-Policy same-origin always; add_header Cross-Origin-Embedder-Policy require-corp always; }
```

(`add_header` in a `location` replaces the server-level ones, hence the repetition.)

#### Loading bar

`<head>` carries `window.__BOOT__` (the boot files and their sizes) and a tiny tracker
(`scripts/pwa/boot-progress.inline.js`) that tees the body of each matching `fetch()` and counts
bytes as they stream in; the loading screen shows `loaded / total MB`. `index.html` also preloads
`filament.wasm` and the asset manifest.

#### Background Sync (cloud queue)

`CloudClient` (`src/game/network/cloud-client.ts`) queues progress/ghost
writes in `localStorage` (`CLOUD_QUEUE_KEY`) when the cloud API is
unreachable, and already flushes that queue on the browser's `online` event.
When a write is queued *while offline*, it additionally registers a
`cloud-flush` Background Sync tag so the browser can wake the service worker
once connectivity returns, even if the `online` event is missed. Because the
queue lives in `localStorage` — which service workers can't read — the SW's
`sync` handler can't flush it directly; it instead posts a message to any
open tab, which runs the same in-page flush. **This means a fully closed tab
still needs to be reopened once to actually send queued writes** — Background
Sync here buys resilience against missed `online` events, not a truly
backgrounded flush. Unsupported browsers (Safari) simply keep relying on the
`online` listener.

#### Install prompt

`src/pwa/install-prompt.js` captures `beforeinstallprompt`, suppresses the
browser's own mini-infobar, and shows a dismissible "Install Marbles 3D"
banner (`#install-banner` in `src/ui/templates/menus.html`) on the main menu
once `src/pwa/pwa-state.js` records that the player has finished at least one
level. Dismissal is remembered in `localStorage` and the banner won't
reappear that session. No-ops on browsers without the event (Firefox, Safari).

#### Shortcuts & share target

- **Shortcuts** (`public/manifest.webmanifest`): "Quick Play" launches
  `?shortcut=quickplay`, which `src/pwa/shortcuts.js` resolves to the last
  level the player finished (tracked alongside the install-prompt flag);
  "Campaign" just opens the app to its default level-select screen.
- **Share target**: sharing a workshop level URL to the installed app (e.g.
  from another player's chat link) opens `?shared_workshop_url=<url>`;
  `src/pwa/share-target.js` fetches it, imports it the same way the map
  editor's workshop-package import does, and drops it into "Community
  Levels" on the level-select screen.

#### Periodic Background Sync (leaderboard refresh)

Where supported and permitted (`periodic-background-sync` permission —
currently installed PWAs on Chrome/Android only), `src/pwa/register-sw.ts`
registers a `leaderboard-refresh` tag with a ~24h minimum interval. The SW's
`periodicsync` handler re-fetches any leaderboard responses already sitting
in its API cache so scores are reasonably fresh even if the app hasn't been
opened. It only refreshes leaderboards a player has already viewed — it can't
discover new ones on its own.

### Install steps

1. Deploy with COOP/COEP headers.
2. Open in Chrome Android → menu → **Install app** (or Add to Home Screen on iOS Safari).
3. Launch from home screen in landscape.

### Known limitations

| Platform | Limitation |
|----------|------------|
| **iOS Safari** | SharedArrayBuffer may be unavailable → physics falls back or fails; install is “Add to Home Screen” only (no Web Push, no Background Sync, no `beforeinstallprompt`). |
| **iOS PWA** | `COEP: require-corp` + cross-origin Filament CDN can block WASM; self-host Filament for best results. |
| **Android Chrome** | Installable with manifest + SW; prefer Wi‑Fi first run (~14 MB precache as of the 24-map manifest). |
| **Credentialless** | If third-party CORP blocks assets, consider `Cross-Origin-Embedder-Policy: credentialless` (document tradeoffs before switching). |
| **Background Sync** | Flushes the cloud queue by waking an *open* tab, not a fully closed one — the queue lives in `localStorage`, which the SW can't read directly. |
| **Periodic Background Sync** | Chromium-only, and only after the browser grants the `periodic-background-sync` permission (typically after the PWA is installed and used a few times); Safari/Firefox never get it and rely on a normal visit to refresh leaderboards. |

## Testing checklist

- [ ] Tutorial completable on mid-range Android Chrome (touch only)
- [ ] Touch remapping persists after Save & Apply
- [ ] 30–60 FPS on `medium` tutorial with mobile preset
- [ ] PWA installs on Android Chrome when served with COOP/COEP
- [ ] After one online visit, reloading fully offline still reaches the level menu and a level loads and plays
- [ ] Install banner appears on the main menu after finishing a level (once, and stays dismissed after "Not now")
- [ ] Cloud queue (progress/ghosts) flushes automatically after going back online
- [ ] Lighthouse PWA audit ≥ 90

## File map

| File | Purpose |
|------|---------|
| `src/input/touch-controls.js` | Joystick, buttons, camera, pinch |
| `src/platform/mobile-presets.js` | First-run mobile graphics |
| `src/pwa/register-sw.ts` | SW registration + periodic sync registration + SW→page flush relay |
| `src/pwa/install-prompt.js` | `beforeinstallprompt` capture + menu banner |
| `src/pwa/pwa-state.js` | "Has played a level" / "last played level" flags |
| `src/pwa/shortcuts.js` | Resolves the manifest's Quick Play shortcut |
| `src/pwa/share-target.js` | Imports a shared workshop level URL into Community Levels |
| `public/manifest.webmanifest` | PWA manifest (icons, screenshots, shortcuts, share target) |
| `public/screenshots/` | App-store screenshots referenced by the manifest |
| `sw/sw.js` | Service worker (Workbox precache, cache strategies, background/periodic sync) |
| `scripts/pwa/` | Tier classification, asset hashing, `packs.json` / `version.json`, boot-progress tracker |
| `src/pwa/offline-packs.ts`, `offline-panel.ts`, `update-prompt.ts` | Chapter downloads, Settings → Offline, update toast |
