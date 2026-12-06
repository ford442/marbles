/**
 * Browser ↔ server determinism for ranked runs: play a ranked run in the real
 * game (Chromium, Filament, the real level loader and frame loop), then replay
 * the input track the browser recorded in the Node verifier (server/verify-run.ts)
 * and require the same world fingerprint and the same finishing step.
 *
 * Inputs are scripted (`?rankedScript=1`, `__marblesRankedInput`) from the
 * level's authored solution so the run finishes without a human; everything
 * downstream of the input — world build, stepping, recording — is the game's.
 *
 *   npm run dev &   # or a preview build
 *   BASE_URL=http://localhost:5173/ node --experimental-strip-types --no-warnings tests/e2e/ranked-run.mjs [levelId...]
 */
import fs from 'node:fs';
import { chromium } from 'playwright';
import { mapToRuntimeLevel } from '../../src/levels/map-normalize.js';
import { marblesInfo } from '../../src/marbles_data.js';
import { buildRunWorld } from '../../src/game/ranked/run-world.ts';
import { RunSim } from '../../src/game/ranked/run-sim.ts';
import { trackFromSolution, trackSteps } from '../../src/game/ranked/input-track.ts';
import { verifyRun } from '../../server/verify-run.ts';

const BASE_URL = process.env.BASE_URL || 'http://localhost:5173/';
const LEVELS = process.argv.slice(2).length ? process.argv.slice(2) : ['tutorial', 'quantum_core'];
const REF = marblesInfo.find((m) => m.id === 'classic_red');
const manifest = JSON.parse(fs.readFileSync(new URL('../../assets/manifest.json', import.meta.url), 'utf8'));

/** The level's solution as per-step inputs, cut at the step the ranked rules finish on. */
async function scriptedSteps(map) {
    const level = mapToRuntimeLevel(map, 'json');
    const world = await buildRunWorld(level, REF);
    const sim = new RunSim(world.host, world.marble, level);
    const steps = [];
    for (const input of trackSteps(trackFromSolution(map.solution.inputs, REF.id, world.worldHash))) {
        sim.step(input);
        steps.push(input);
        if (sim.done) break;
    }
    if (!sim.finished) throw new Error(`${map.id}: the solution does not finish under ranked rules`);
    return steps;
}

// PW_CHROMIUM: a preinstalled Chromium when the pinned Playwright's browser isn't downloaded.
const browser = await chromium.launch({ headless: true, ...(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}) });
let failures = 0;
try {
    for (const levelId of LEVELS) {
        const map = JSON.parse(fs.readFileSync(new URL(`../../assets/${manifest.maps[levelId].file}`, import.meta.url), 'utf8'));
        const steps = await scriptedSteps(map);
        const page = await browser.newPage();
        const errors = [];
        page.on('pageerror', (err) => errors.push(err.message));
        page.on('console', (msg) => { if (/\[RANKED\]/.test(msg.text())) console.log(`  page: ${msg.text()}`); });
        const url = new URL(BASE_URL);
        for (const [k, v] of Object.entries({ ranked: '1', rankedScript: '1', ghosts: '0', renderer: 'simple', physicsWorker: '0' })) {
            url.searchParams.set(k, v);
        }
        await page.goto(url.href);
        await page.waitForFunction(() => window.game && window.__FILAMENT_FULLY_READY__ === true && window.gameReady === true, null, { timeout: 60000 });
        await page.evaluate((s) => { window.__marblesRankedInput = (i) => s[i] ?? null; }, steps);
        await page.evaluate((id) => new Promise((resolve, reject) => {
            window.game.hideLevelSelection(() => window.game.loadLevel(id, { startAtMs: Date.now() }).then(resolve, reject));
        }), levelId);
        const active = await page.evaluate(() => Boolean(window.game.rankedRun?.active));
        if (!active) throw new Error(`${levelId}: the level did not start a ranked run`);
        // Software-rendered CI browsers can run well below real time (the clock
        // drops time past 5 steps a frame), so allow ~20 steps per wall second.
        const timeout = 60000 + Math.ceil(steps.length / 20) * 1000;
        try {
            await page.waitForFunction(() => window.__marblesRanked?.result, null, { timeout });
        } catch (err) {
            const at = await page.evaluate(() => ({ steps: window.game.rankedRun?.sim?.steps, done: window.game.rankedRun?.sim?.done }));
            throw new Error(`${levelId}: no finish after ${timeout / 1000} s (run at step ${at.steps} of ${steps.length}, done=${at.done})`, { cause: err });
        }
        const browserRun = await page.evaluate(() => window.__marblesRanked);
        const server = await verifyRun({ map, marbleId: REF.id, inputs: browserRun.inputs, claimedSteps: browserRun.steps, levelId });
        const ok = server.ok && server.steps === browserRun.steps && server.worldHash.join() === browserRun.worldHash.join();
        console.log(`${ok ? '✓' : '✗'} ${levelId}: browser finished at step ${browserRun.steps} (${browserRun.kernels} kernels, `
            + `${browserRun.droppedWrites} game-side writes dropped); verifier ${server.ok ? `ok at ${server.steps}` : server.reason}; `
            + `submit → ${browserRun.result.status}`);
        if (!ok) failures++;
        if (errors.length) {
            console.log(`  page errors: ${errors.slice(0, 3).join(' | ')}`);
            failures++;
        }
        await page.close();
    }
} finally {
    await browser.close();
}
process.exit(failures ? 1 : 0);
