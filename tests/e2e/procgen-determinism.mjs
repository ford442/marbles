#!/usr/bin/env node
/**
 * Browser half of the generator determinism check: the same (seed, difficulty)
 * must serialise to byte-identical JSON in Node and in Chromium.
 *
 *   - layout: plan + layout (pure arithmetic: the part that could differ by engine)
 *   - full: the validated generation, i.e. the autopilot run in the browser's Rapier
 *     gives the same repairs, solution and par as Node's
 *
 *   npm run test:e2e:procgen
 *
 * Starts its own Vite dev server (the page imports from src/). Set CHROMIUM_PATH
 * to use a system Chromium.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import appConfig from '../../vite.config.js';
import { planCourse } from '../../src/levels/procgen/plan.ts';
import { layoutCourse } from '../../src/levels/procgen/layout.ts';
import { serializeMap } from '../../src/levels/procgen/format.ts';
import { generateCourse } from '../../src/levels/procgen/validate.ts';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

const layoutJobs = [];
for (let seed = 0; seed < 40; seed++) for (const d of [1, 2, 3, 4, 5]) layoutJobs.push([seed, d]);
const fullJobs = [[42, 3], [7, 2], [3, 5], [11, 4], [0, 1]];

const expected = { layout: {}, full: {} };
for (const [seed, d] of layoutJobs) expected.layout[`${seed}:${d}`] = sha256(serializeMap(layoutCourse(planCourse(seed, d)).map));
for (const [seed, d] of fullJobs) {
    const r = await generateCourse(seed, d);
    expected.full[`${seed}:${d}`] = { ok: r.ok, repairs: r.repairs, digest: sha256(serializeMap(r.map)) };
}

const server = await createServer({
    configFile: false,
    root: ROOT,
    base: '/marbles/',
    logLevel: 'error',
    resolve: appConfig.resolve,
    worker: appConfig.worker,
    plugins: appConfig.plugins.filter((plugin) => plugin.name === 'vite-plugin-wasm'),
    optimizeDeps: appConfig.optimizeDeps,
    server: { port: 0, host: '127.0.0.1' },
});
await server.listen();
const address = server.httpServer?.address();
const port = typeof address === 'object' && address ? address.port : 5173;
const url = `http://127.0.0.1:${port}${server.config.base}tests/e2e/procgen-determinism.html`;

const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
});
let failures = 0;
try {
    const page = await browser.newPage();
    page.on('pageerror', (err) => { failures++; console.error('page error:', err.message); });
    await page.goto(url);
    await page.waitForFunction(() => window.procgenReady === true, { timeout: 60000 });
    const got = await page.evaluate((jobs) => window.runProcgen(jobs), { layoutJobs, fullJobs });
    console.log(`browser: ${got.userAgent}`);

    let layoutDiffs = 0;
    for (const [key, digest] of Object.entries(expected.layout)) {
        if (got.layout[key] !== digest) { layoutDiffs++; console.error(`✗ layout ${key}: browser ${String(got.layout[key]).slice(0, 12)}… ≠ node ${digest.slice(0, 12)}…`); }
    }
    if (layoutDiffs) failures++;
    else console.log(`ok   ${layoutJobs.length} layouts are byte-identical in Node and Chromium`);

    for (const [key, want] of Object.entries(expected.full)) {
        const have = got.full[key];
        if (!have || have.digest !== want.digest || have.ok !== want.ok || have.repairs !== want.repairs) {
            failures++;
            console.error(`✗ validated ${key}: browser ${JSON.stringify(have)} ≠ node ${JSON.stringify(want)}`);
        } else console.log(`ok   validated course ${key} (repairs ${want.repairs}) is byte-identical, including its recorded solution`);
    }
} finally {
    await browser.close();
    await server.close();
}
if (failures) {
    console.error(`Procgen determinism check failed (${failures}).`);
    process.exit(1);
}
console.log('Procgen determinism check passed.');
