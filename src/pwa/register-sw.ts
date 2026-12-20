import type { Workbox } from 'workbox-window';

const LEADERBOARD_SYNC_TAG = 'leaderboard-refresh';

/** Periodic Background Sync (Chromium; not in the DOM lib typings). */
interface PeriodicSyncManager {
    register(tag: string, options?: { minInterval?: number }): Promise<void>;
}
const LEADERBOARD_SYNC_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Ask the SW to refresh cached leaderboards ~daily, when the browser supports it. */
async function registerPeriodicLeaderboardSync(registration: ServiceWorkerRegistration): Promise<void> {
    if (!('periodicSync' in registration)) return;
    try {
        // 'periodic-background-sync' is a Chromium-only PermissionName.
        const status = await navigator.permissions?.query({ name: 'periodic-background-sync' as PermissionName });
        if (status && status.state !== 'granted') return;
        const { periodicSync } = registration as ServiceWorkerRegistration & { periodicSync: PeriodicSyncManager };
        await periodicSync.register(LEADERBOARD_SYNC_TAG, {
            minInterval: LEADERBOARD_SYNC_MIN_INTERVAL_MS,
        });
    } catch (err) {
        console.warn('[PWA] Periodic background sync registration failed:', err);
    }
}

/** Relay the SW's "connectivity is back" nudge into a queue flush on the page. */
function listenForCloudFlushRequests(): void {
    navigator.serviceWorker.addEventListener('message', (event: MessageEvent<unknown>) => {
        const data = event.data;
        const type = typeof data === 'object' && data !== null ? (data as { type?: unknown }).type : undefined;
        if (type === 'CLOUD_FLUSH_REQUEST') {
            import('../game/network/cloud-client.ts').then(({ scheduleQueueFlush }) => {
                scheduleQueueFlush();
            }).catch(() => {});
        }
    });
}

type UpdateListener = () => void;

let workbox: Workbox | null = null;
let updateWaiting = false;
const updateListeners = new Set<UpdateListener>();

/** Called when a new build finished installing and waits for the player to accept it. */
export function onUpdateReady(listener: UpdateListener): () => void {
    updateListeners.add(listener);
    if (updateWaiting) listener();
    return () => { updateListeners.delete(listener); };
}

/** Activate the waiting build and reload once it controls the page. */
export function applyUpdate(): void {
    if (!workbox) return;
    workbox.addEventListener('controlling', () => window.location.reload());
    workbox.messageSkipWaiting();
}

/** Ask the browser to look for a new service worker now. */
export async function checkForUpdate(): Promise<void> {
    await workbox?.update();
}

/**
 * Register the PWA service worker (production builds only: dev has none).
 * COOP/COEP must be set by the host (see vite.config.js / scripts/verify-deploy.mjs).
 */
export function registerServiceWorker(): void {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
    if (!import.meta.env?.PROD) return;

    const base = import.meta.env?.BASE_URL || '/marbles/';
    const normalizedBase = base.endsWith('/') ? base : `${base}/`;
    const swPath = `${normalizedBase}sw.js`;
    const expectedScope = `${window.location.origin}${normalizedBase}`;

    listenForCloudFlushRequests();

    const start = () => {
        // Unregister any stale service workers registered outside our scope
        // (e.g. old root-scope SW from a previous deployment at /), then register
        // the current SW once cleanup has settled.
        navigator.serviceWorker.getRegistrations().then((registrations) => {
            const cleanups = registrations
                .filter((reg) => reg.scope !== expectedScope)
                .map((reg) => reg.unregister().catch(() => {}));
            return Promise.allSettled(cleanups);
        }).catch(() => {}).then(() => import('workbox-window')).then(({ Workbox: WorkboxCtor }) => {
            const wb = new WorkboxCtor(swPath, { scope: normalizedBase });
            workbox = wb;
            // A first install activates at once; a waiting worker is always an update.
            wb.addEventListener('waiting', () => {
                updateWaiting = true;
                updateListeners.forEach((listener) => listener());
            });
            wb.register().then((registration) => {
                if (registration) void registerPeriodicLeaderboardSync(registration);
            }).catch((err) => {
                console.warn('[PWA] Service worker registration failed:', err);
            });
        }).catch((err) => {
            console.warn('[PWA] Service worker setup failed:', err);
        });
    };
    // main.js awaits before this runs, so `load` may already have fired.
    if (document.readyState === 'complete') start();
    else window.addEventListener('load', start, { once: true });
}
