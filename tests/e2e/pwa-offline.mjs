/**
 * PWA acceptance against a production build (npm run build && npm run preview):
 *   BASE_URL=http://localhost:4173/marbles/ node tests/e2e/pwa-offline.mjs
 *
 *  - first visit precaches exactly the shell tier (no packs, no editor files)
 *  - the page is cross-origin isolated (COOP/COEP survive the service worker)
 *  - "download for offline" caches a chapter pack from packs.json
 *  - the game boots offline afterwards and the live commit is shown
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const base = new URL(process.env.BASE_URL || 'http://localhost:4173/marbles/');
const browser = await chromium.launch({
    headless: true,
    ...(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}),
});
try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));

    const [report, packs, tiers] = await Promise.all([
        fetch(new URL('precache-report.json', base)).then((r) => r.json()),
        fetch(new URL('packs.json', base)).then((r) => r.json()),
        fetch(new URL('precache-tiers.json', base)).then((r) => r.json()),
    ]);

    await page.goto(base.href);
    await page.waitForFunction(() => navigator.serviceWorker?.controller || false, null, { timeout: 60000 }).catch(async () => {
        await page.reload();
        await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 60000 });
    });
    assert.equal(await page.evaluate(() => crossOriginIsolated), true, 'page must be cross-origin isolated');

    const cached = await page.evaluate(async () => {
        const out = {};
        for (const name of await caches.keys()) out[name] = (await (await caches.open(name)).keys()).map((r) => new URL(r.url).pathname);
        return out;
    });
    const precacheName = Object.keys(cached).find((n) => n.includes('precache'));
    assert.ok(precacheName, `no workbox precache cache in ${Object.keys(cached)}`);
    const precached = cached[precacheName];
    assert.equal(precached.length, report.count, 'precache holds exactly the shell tier');
    for (const url of [...tiers.editor, ...tiers.common, ...tiers.packs.flatMap((p) => p.files)]) {
        assert.ok(!precached.some((p) => p.endsWith(`/${url}`)), `${url} must not be precached`);
    }
    console.log(`precache: ${precached.length} files, ${(report.bytes / 1e6).toFixed(1)} MB`);

    // Live commit: shown in Settings → Offline.
    await page.waitForFunction(() => window.game && window.__FILAMENT_FULLY_READY__ === true, null, { timeout: 60000 });
    const versionText = await page.evaluate(async () => {
        document.querySelector('.settings-tab[data-tab="offline"]')?.click();
        for (let i = 0; i < 50 && !/Live:/.test(document.getElementById('offline-version')?.textContent ?? ''); i++) await new Promise((r) => setTimeout(r, 100));
        return document.getElementById('offline-version')?.textContent;
    });
    const live = await fetch(new URL('version.json', base)).then((r) => r.json());
    assert.match(versionText, new RegExp(`Live: ${live.shortCommit}`));

    // Download the first chapter pack through the settings UI.
    const packId = packs.packs[0].id;
    // The settings panel is closed: click through the DOM instead of by pointer.
    await page.waitForSelector('#offline-packs button', { state: 'attached' });
    await page.evaluate(() => document.querySelector('#offline-packs .setting-item button').click());
    await page.waitForFunction(() => /Available offline/.test(document.querySelector('#offline-packs .setting-item')?.textContent ?? ''), null, { timeout: 60000 });
    console.log(`pack "${packId}" downloaded`);

    await context.setOffline(true);
    await page.reload();
    await page.waitForFunction(() => window.game && window.__FILAMENT_FULLY_READY__ === true, null, { timeout: 60000 });
    console.log('game booted offline');
    assert.deepEqual(errors.filter((e) => !/Failed to fetch|NetworkError/.test(e)), []);
    console.log('PWA offline check passed');
} finally {
    await browser.close();
}
