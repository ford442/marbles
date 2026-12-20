// Settings → Offline: build/commit, update check, per-chapter downloads.
import { applyUpdate, checkForUpdate, onUpdateReady } from './register-sw.ts';
import {
    downloadPack, formatBytes, loadPacksManifest, packStatus, removePack,
    type PacksManifest,
} from './offline-packs.ts';

declare const __BUILD_COMMIT__: string | undefined;

interface LiveVersion { commit: string; shortCommit: string; builtAt: string }

export const BUILD_COMMIT: string = typeof __BUILD_COMMIT__ === 'undefined' ? 'dev' : __BUILD_COMMIT__;

/** version.json is never cached: it names the commit the host serves right now. */
async function fetchLiveVersion(): Promise<LiveVersion | null> {
    try {
        const base = import.meta.env?.BASE_URL || '/';
        const url = new URL(`${base.endsWith('/') ? base : `${base}/`}version.json`, window.location.origin);
        const res = await fetch(url.href, { cache: 'no-store' });
        return res.ok ? await res.json() as LiveVersion : null;
    } catch {
        return null;
    }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

/** Fills #offline-version / #offline-packs once the settings shell exists. Safe to call twice. */
export function initOfflinePanel(): void {
    const versionEl = document.getElementById('offline-version');
    const packsEl = document.getElementById('offline-packs');
    const updateBtn = document.getElementById('offline-check-update') as HTMLButtonElement | null;
    const updateStatus = document.getElementById('offline-update-status');
    if (!versionEl || !packsEl || packsEl.dataset.ready === '1') return;
    packsEl.dataset.ready = '1';

    versionEl.textContent = `This build: ${BUILD_COMMIT.slice(0, 7)}`;
    void fetchLiveVersion().then((live) => {
        if (!live) return;
        const stale = BUILD_COMMIT !== 'dev' && live.commit !== BUILD_COMMIT;
        versionEl.textContent = `This build: ${BUILD_COMMIT.slice(0, 7)} · Live: ${live.shortCommit}${stale ? ' (update available)' : ''}`;
    });

    onUpdateReady(() => {
        if (updateStatus) updateStatus.textContent = 'A new version is ready.';
        if (updateBtn) updateBtn.textContent = 'Restart to update';
        if (updateBtn) updateBtn.dataset.ready = '1';
    });
    updateBtn?.addEventListener('click', async () => {
        if (updateBtn.dataset.ready === '1') { applyUpdate(); return; }
        if (updateStatus) updateStatus.textContent = 'Checking…';
        try {
            await checkForUpdate();
            if (updateStatus && updateBtn.dataset.ready !== '1') updateStatus.textContent = 'You are up to date.';
        } catch {
            if (updateStatus) updateStatus.textContent = 'Could not check (offline?).';
        }
    });

    void loadPacksManifest().then((manifest) => {
        if (!manifest) {
            packsEl.textContent = 'Offline packs are available in installed production builds.';
            return;
        }
        for (const pack of manifest.packs) packsEl.appendChild(renderPack(manifest, pack.id, pack.name));
    });
}

function renderPack(manifest: PacksManifest, id: string, name: string): HTMLElement {
    const row = el('div', 'setting-item');
    const label = el('div', 'setting-label');
    const title = el('span', undefined, name);
    const button = el('button', 'settings-select');
    label.append(title, button);
    const detail = el('p', 'setting-description');
    const bar = el('progress');
    bar.max = 1;
    bar.value = 0;
    bar.hidden = true;
    row.append(label, detail, bar);

    const refresh = async () => {
        const status = await packStatus(manifest, id);
        const pack = manifest.packs.find((p) => p.id === id);
        detail.textContent = status.complete
            ? `Available offline (${formatBytes(status.totalBytes)})`
            : `${formatBytes(status.totalBytes - status.cachedBytes)} to download · ${pack?.files.length ?? 0} level files`;
        button.textContent = status.complete ? 'Remove' : 'Download';
        button.dataset.state = status.complete ? 'done' : 'todo';
    };
    button.addEventListener('click', async () => {
        button.disabled = true;
        try {
            if (button.dataset.state === 'done') {
                await removePack(manifest, id);
            } else {
                bar.hidden = false;
                await downloadPack(manifest, id, (loaded, total) => { bar.value = total ? loaded / total : 0; });
            }
        } catch (err) {
            detail.textContent = `Failed: ${(err as Error).message}`;
        } finally {
            bar.hidden = true;
            button.disabled = false;
            await refresh();
        }
    });
    void refresh();
    return row;
}
