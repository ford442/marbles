// Level packs: per-chapter files (maps, environments, tracks) plus the shared
// lazily loaded game chunks, cached for offline play on request. The build
// lists them in packs.json (scripts/pwa/tiers.mjs). Files go into the same
// cache the service worker's /assets/ route reads (sw/sw.js RUNTIME_CACHE), so
// a downloaded pack is served cache-first and survives updates only while the
// build still serves those hashed names.

export const RUNTIME_CACHE = 'marbles-assets-v1';

export interface PackFile { url: string; size: number }
export interface PackInfo { id: string; name: string; bytes: number; files: PackFile[] }
export interface PacksManifest {
    version: string;
    common: { files: PackFile[]; bytes: number };
    packs: PackInfo[];
    all: string[];
}
export interface PackStatus { cachedBytes: number; totalBytes: number; complete: boolean }

function baseUrl(): string {
    const base = import.meta.env?.BASE_URL || '/';
    return new URL(base.endsWith('/') ? base : `${base}/`, window.location.origin).href;
}

let manifestPromise: Promise<PacksManifest | null> | null = null;

/** packs.json of the running build (null in dev, where nothing is tiered). */
export function loadPacksManifest(): Promise<PacksManifest | null> {
    manifestPromise ??= fetch(new URL('packs.json', baseUrl()).href)
        .then((res) => (res.ok ? res.json() as Promise<PacksManifest> : null))
        .catch(() => null);
    return manifestPromise;
}

const absolute = (url: string): string => new URL(url, baseUrl()).href;

/** Files a chapter needs offline: its own plus the shared game chunks. */
export function filesForPack(manifest: PacksManifest, id: string): PackFile[] | null {
    const pack = manifest.packs.find((p) => p.id === id);
    if (!pack) return null;
    const seen = new Set<string>();
    return [...manifest.common.files, ...pack.files].filter((f) => !seen.has(f.url) && !!seen.add(f.url));
}

export async function packStatus(manifest: PacksManifest, id: string): Promise<PackStatus> {
    const files = filesForPack(manifest, id) ?? [];
    const totalBytes = files.reduce((n, f) => n + f.size, 0);
    if (typeof caches === 'undefined') return { cachedBytes: 0, totalBytes, complete: false };
    const cache = await caches.open(RUNTIME_CACHE);
    let cachedBytes = 0;
    for (const file of files) {
        if (await cache.match(absolute(file.url), { ignoreVary: true })) cachedBytes += file.size;
    }
    return { cachedBytes, totalBytes, complete: totalBytes > 0 && cachedBytes === totalBytes };
}

/**
 * Download a chapter pack. Resolves when every file is cached; `onProgress`
 * receives real bytes read from the response bodies.
 */
export async function downloadPack(
    manifest: PacksManifest,
    id: string,
    onProgress: (loaded: number, total: number) => void = () => {},
    signal?: AbortSignal,
): Promise<void> {
    const files = filesForPack(manifest, id);
    if (!files) throw new Error(`Unknown level pack "${id}"`);
    const cache = await caches.open(RUNTIME_CACHE);
    const total = files.reduce((n, f) => n + f.size, 0);
    let done = 0;
    onProgress(0, total);

    for (const file of files) {
        const url = absolute(file.url);
        if (await cache.match(url, { ignoreVary: true })) {
            done += file.size;
            onProgress(done, total);
            continue;
        }
        const res = await fetch(url, signal ? { signal } : undefined);
        if (!res.ok || !res.body) throw new Error(`Failed to download ${file.url} (${res.status})`);
        const [forCache, forCount] = res.body.tee();
        const reader = forCount.getReader();
        const count = (async () => {
            let seen = 0;
            for (;;) {
                const { done: finished, value } = await reader.read();
                if (finished) break;
                seen += value.length;
                onProgress(done + Math.min(seen, file.size), total);
            }
        })();
        await Promise.all([
            cache.put(url, new Response(forCache, { status: res.status, headers: res.headers })),
            count,
        ]);
        done += file.size;
        onProgress(done, total);
    }
}

/** Remove a chapter's own files (shared game chunks stay: other chapters use them). */
export async function removePack(manifest: PacksManifest, id: string): Promise<void> {
    const pack = manifest.packs.find((p) => p.id === id);
    if (!pack) return;
    const cache = await caches.open(RUNTIME_CACHE);
    const others = new Set(manifest.packs.filter((p) => p.id !== id).flatMap((p) => p.files.map((f) => f.url)));
    for (const file of pack.files) {
        if (!others.has(file.url)) await cache.delete(absolute(file.url), { ignoreVary: true });
    }
}

export function formatBytes(n: number): string {
    if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(n / 1e3))} KB`;
}
