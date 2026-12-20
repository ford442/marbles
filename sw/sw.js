// Service worker (built by vite-plugin-pwa, strategy injectManifest).
//
//  - Precache: only the shell tier (scripts/pwa/tiers.mjs). Workbox keeps the
//    precache revisioned and removes entries that left the manifest, so a new
//    deploy cleans up after itself with no version constant to bump.
//  - Hashed files (everything under assets/) are immutable: cache-first, never
//    re-requested in the background.
//  - Level packs and lazily loaded chunks live in RUNTIME_CACHE. The page
//    fills it on demand or from "Download for offline"; on activate it is
//    trimmed to the URLs the new build can still serve (packs.json `all`).
//  - The editor is never precached for players; it is cached after first use.
import { cleanupOutdatedCaches, precacheAndRoute, createHandlerBoundToURL, matchPrecache } from 'workbox-precaching';
import { registerRoute, NavigationRoute } from 'workbox-routing';
import { CacheFirst, NetworkFirst } from 'workbox-strategies';
import { CacheableResponsePlugin } from 'workbox-cacheable-response';

const API_CACHE = 'marbles3d-api-v1';
const RUNTIME_CACHE = 'marbles-assets-v1';
const SCOPE = new URL('./', self.location.href).pathname;
const API_PATH_RE = /\/v1\/marbles\//;

cleanupOutdatedCaches();
// Pre-workbox builds used `marbles3d-v<N>` caches: drop them on activate.
const LEGACY_CACHE_RE = /^marbles3d-v\d+$/;

precacheAndRoute(self.__WB_MANIFEST, {
    // The page is cached and served as the app shell for any navigation in scope.
    ignoreURLParametersMatching: [/.*/],
});

registerRoute(new NavigationRoute(createHandlerBoundToURL(`${SCOPE}index.html`), {
    denylist: [API_PATH_RE],
}));

// Cloud backend reads: network first, last answer when offline. Writes
// (PUT/POST) are queued by CloudClient itself and never touch the SW.
registerRoute(
    ({ url, request }) => API_PATH_RE.test(url.pathname) && request.method === 'GET',
    new NetworkFirst({ cacheName: API_CACHE, plugins: [new CacheableResponsePlugin({ statuses: [200] })] }),
);

// Everything under assets/ carries a content hash in its name.
registerRoute(
    ({ url, request }) => request.method === 'GET'
        && url.origin === self.location.origin
        && url.pathname.startsWith(`${SCOPE}assets/`),
    new CacheFirst({
        cacheName: RUNTIME_CACHE,
        matchOptions: { ignoreVary: true },
        plugins: [new CacheableResponsePlugin({ statuses: [200] })],
    }),
);

self.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
        const names = await caches.keys();
        await Promise.all(names.filter((n) => LEGACY_CACHE_RE.test(n)).map((n) => caches.delete(n)));
        await trimRuntimeCache();
        await self.clients.claim();
    })());
});

/** Delete cached assets the new build no longer serves (their hashed names changed). */
async function trimRuntimeCache() {
    try {
        const res = await matchPrecache('packs.json');
        if (!res) return;
        const { all } = await res.json();
        const live = new Set(all.map((p) => `${SCOPE}${p}`));
        const cache = await caches.open(RUNTIME_CACHE);
        for (const request of await cache.keys()) {
            if (!live.has(new URL(request.url).pathname)) await cache.delete(request);
        }
    } catch (err) {
        console.warn('[SW] runtime cache trim failed:', err);
    }
}

async function notifyClients(message) {
    const clients = await self.clients.matchAll({ type: 'window' });
    for (const client of clients) client.postMessage(message);
}

// CloudClient (src/game/network/cloud-client.ts) queues progress/ghost writes
// in localStorage — inaccessible from the SW — and registers this tag when it
// enqueues an item while offline. We ask any open page to flush its own queue
// once the browser tells us connectivity is back.
self.addEventListener('sync', (event) => {
    if (event.tag === 'cloud-flush') {
        event.waitUntil(notifyClients({ type: 'CLOUD_FLUSH_REQUEST' }));
    }
});

// Refreshes cached ghost-leaderboard GET responses roughly once a day.
self.addEventListener('periodicsync', (event) => {
    if (event.tag === 'leaderboard-refresh') {
        event.waitUntil(refreshLeaderboardCache());
    }
});

async function refreshLeaderboardCache() {
    const cache = await caches.open(API_CACHE);
    const requests = await cache.keys();
    await Promise.all(requests
        .filter((req) => /\/leaderboards\//.test(new URL(req.url).pathname))
        .map(async (req) => {
            try {
                const response = await fetch(req);
                if (response.ok) await cache.put(req, response);
            } catch {
                // Offline — keep the stale cached entry.
            }
        }));
}
