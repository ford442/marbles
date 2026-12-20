/**
 * Check the built editor worker accepts a message sent before its external
 * Rapier WASM finishes loading. Serve dist with Vite preview first:
 * BASE_URL=http://localhost:5173/marbles/ node tests/e2e/rapier-worker-production.mjs
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const base = new URL(process.env.BASE_URL || 'http://localhost:5173/marbles/');
const browser = await chromium.launch({
    headless: true,
    ...(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}),
});
try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    await page.goto(base.href);
    const result = await page.evaluate(async (baseUrl) => {
        // packs.json `all` lists every file of the build (runtime assets carry content hashes).
        const { all } = await fetch(new URL('packs.json', baseUrl)).then((r) => r.json());
        const manifest = all.map((p) => new URL(p, baseUrl).href);
        const mapUrl = manifest.find((url) => /\/assets\/maps\/tutorial\.[0-9a-f]{8}\.json$/.test(url));
        const map = await fetch(mapUrl).then((r) => r.json());
        const workerUrl = manifest.find((url) => /\/autopilot-worker-[^/]+\.js$/.test(url));
        if (!workerUrl) throw new Error('Production autopilot worker not found');
        return new Promise((resolve, reject) => {
            const worker = new Worker(workerUrl, { type: 'module' });
            const timer = setTimeout(() => {
                worker.terminate();
                reject(new Error('Autopilot worker timed out'));
            }, 30000);
            worker.onmessage = (event) => {
                clearTimeout(timer);
                worker.terminate();
                resolve(event.data);
            };
            worker.onerror = (event) => {
                clearTimeout(timer);
                worker.terminate();
                reject(new Error(event.message || 'Autopilot worker failed'));
            };
            worker.postMessage({ id: 1, map });
        });
    }, base.href);
    assert.equal(result.id, 1);
    assert.ok(result.report, result.error);
    assert.deepEqual(result.report.staticProblems, []);
    console.log('Production autopilot worker accepted the immediate message and simulated the tutorial.');

    let blocked = 0;
    await page.route('**/assets/rapier_wasm3d_bg-*.wasm', (route) => {
        blocked++;
        return route.abort();
    });
    const failures = await page.evaluate(async (baseUrl) => {
        const { all } = await fetch(new URL('packs.json', baseUrl)).then((r) => r.json());
        const manifest = all.map((p) => new URL(p, baseUrl).href);
        const run = (pattern, message) => new Promise((resolve, reject) => {
            const url = manifest.find((entry) => pattern.test(entry));
            if (!url) return reject(new Error('Production worker not found'));
            const worker = new Worker(url, { type: 'module' });
            const timer = setTimeout(() => {
                worker.terminate();
                reject(new Error('Worker did not report WASM failure'));
            }, 30000);
            worker.onmessage = (event) => {
                clearTimeout(timer);
                worker.terminate();
                resolve(event.data);
            };
            worker.onerror = (event) => {
                clearTimeout(timer);
                worker.terminate();
                reject(new Error(event.message || 'Worker crashed instead of reporting WASM failure'));
            };
            worker.postMessage(message);
        });
        return [
            await run(/\/physics-worker-[^/]+\.js$/, {
                type: 'INIT_BUFFERS',
                transformSab: new SharedArrayBuffer(64),
                commandSab: new SharedArrayBuffer(64),
                raycastSab: new SharedArrayBuffer(64),
            }),
            await run(/\/autopilot-worker-[^/]+\.js$/, { id: 2, map: {} }),
        ];
    }, base.href);
    assert.equal(blocked, 2, 'Both workers must request the external WASM');
    assert.equal(failures[0].type, 'INIT_ERROR');
    assert.ok(failures[0].message);
    assert.equal(failures[1].id, 2);
    assert.ok(failures[1].error);
    console.log('Both production workers report an external WASM load failure.');
} finally {
    await browser.close();
}
