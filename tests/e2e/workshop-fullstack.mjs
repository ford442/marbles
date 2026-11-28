/**
 * The workshop acceptance path, end to end: a player builds a map in the
 * editor, records a solution in a playtest and publishes it; a second player
 * opens the share link and plays a ranked run that the server verifies; the
 * leaderboard holds only verified runs; a third player races their ghosts.
 *
 * Needs the API and the game running:
 *   (cd backend && MARBLES_STORAGE=memory ENABLE_LEGACY_MUSIC_API=0 uvicorn storage.main:app --port 7860) &
 *   npm run dev &
 *   API_URL=http://localhost:7860 BASE_URL=http://localhost:5173/marbles/ \
 *     node --experimental-strip-types --no-warnings tests/e2e/workshop-fullstack.mjs
 *
 * Inputs are scripted (`rankedScript=1`) from the autopilot's route; the
 * runs, uploads and verification are the real ones.
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createEmptyMap, serializeMap, syncGoalsFromZones } from '../../src/editor/map-document.ts';
import { checkMapWinnable } from '../../src/editor/autopilot-check.ts';
import { decodeInputTrackString, trackSteps } from '../../src/game/ranked/input-track.ts';

const API = (process.env.API_URL || 'http://localhost:7860').replace(/\/$/, '');
const SITE = process.env.BASE_URL || 'http://localhost:5173/';
const extra = [
  { type: 'goal', pos: { x: 0, y: -1.75, z: 10 } },
  { type: 'boost_pad', pos: [0, -1.75, -4], strength: 6 },
  { type: 'magnet', pos: [16, 0, 0], strength: 10, radius: 4 },
];
const map = createEmptyMap(); map.schemaVersion = 2; map.zones.push(...extra); syncGoalsFromZones(map);
const report = await checkMapWinnable(serializeMap(map));
const steps = [...trackSteps(decodeInputTrackString(report.track))];

const browser = await chromium.launch({ headless: true, ...(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}) });
async function player(deviceId, name) {
  const ctx = await browser.newContext();
  await ctx.addInitScript(({ api, deviceId, name }) => {
    window.__MARbles_TEST_API_URL__ = api;
    localStorage.setItem('marbles3d_device_id', deviceId);
    localStorage.setItem('marbles3d_cloud_opt_in', '1');
    localStorage.setItem('marbles3d_cloud_display_name', name);
  }, { api: API, deviceId, name });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  return page;
}

// 1. Author builds, records a solution, publishes.
const author = await player('aaaaaaaa-1111-4111-8111-111111111111', 'Author');
await author.goto(SITE + '?editor=1&rankedScript=1');
await author.waitForFunction(() => window.game?.mapEditor?.isActive, null, { timeout: 90000 });
await author.evaluate(async ({ zones, steps }) => {
  window.__marblesRankedInput = (i) => steps[i] ?? null;
  const ed = window.game.mapEditor;
  ed.map.schemaVersion = 2; ed.map.name = 'Fullstack Test'; ed.map.id = 'fullstack_test';
  for (const z of zones) ed.map.zones.push(z);
  await ed.rebuildPreview();
  await ed.playtest({ record: true });
}, { zones: extra, steps });
await author.waitForFunction(() => window.game.mapEditor.solution?.source === 'playtest', null, { timeout: 120000 });
await author.evaluate(() => window.game.mapEditor.exitPlaytest());
await author.evaluate(() => window.game.mapEditor.publishToCloud());
await author.waitForFunction(() => /Published|Publish failed|Cannot publish/.test(document.getElementById('editor-status')?.textContent ?? ''), null, { timeout: 60000 });
const pubStatus = await author.textContent('#editor-status');
console.log('1. author:', pubStatus);
assert.match(pubStatus, /^Published/);
const id = pubStatus.match(/workshop%3A([0-9a-f-]+)|workshop:([0-9a-f-]+)/)?.slice(1).find(Boolean);
if (!id) throw new Error('no workshop id');

// 2. Another player opens the link and plays a ranked run.
const racer = await player('bbbbbbbb-2222-4222-8222-222222222222', 'Racer');
await racer.addInitScript((s) => { window.__marblesRankedInput = (i) => s[i] ?? null; }, steps);
await racer.goto(`${SITE}?map=workshop:${id}&ranked=1&rankedScript=1&ghosts=3`);
await racer.waitForFunction(() => window.__marblesRanked?.result, null, { timeout: 180000 });
const racerRun = await racer.evaluate(() => ({ levelId: window.game.currentLevel, ...window.__marblesRanked, inputs: undefined }));
console.log('2. racer:', JSON.stringify({ level: racerRun.levelId, steps: racerRun.steps, result: racerRun.result }));
assert.equal(racerRun.result.status, 'verified');
assert.equal(racerRun.result.steps, racerRun.steps, 'the server replay finished on the browser\'s step');

// 3. Leaderboard: verified entries only.
const board = await (await fetch(`${API}/v1/marbles/leaderboards/${encodeURIComponent('workshop:' + id)}?limit=10`, { headers: { Authorization: 'Bearer cccccccc-3333-4333-8333-333333333333' } })).json();
assert.ok(board.entries.length >= 2 && board.entries.every((e) => e.ghostId), 'author + racer, each with a verified ghost');
assert.ok(board.entries.some((e) => e.displayName === 'Author'), 'the author is named');
console.log('3. board:', JSON.stringify(board.entries.map((e) => ({ rank: e.rank, name: e.displayName, t: e.timeSec, ghost: Boolean(e.ghostId) }))));

// 4. A third player races the verified ghosts.
const third = await player('cccccccc-3333-4333-8333-333333333333', 'Third');
await third.goto(`${SITE}?map=workshop:${id}&ranked=1&ghosts=3`);
await third.waitForFunction(() => window.game?.rankedRun?.active, null, { timeout: 120000 });
await third.waitForFunction(() => (window.game.rankedRun.ghosts?.length ?? 0) > 0, null, { timeout: 30000 }).catch(() => {});
console.log('4. third player races', await third.evaluate(() => window.game.rankedRun.ghosts.map((g) => `#${g.rank} ${g.displayName} ${g.timeSec}s (${g.frames.length} frames)`)));
assert.ok(await third.evaluate(() => window.game.rankedRun.ghosts.length) >= 2, 'the third player races the verified ghosts');
const errors = [...author.errors, ...racer.errors, ...third.errors];
assert.deepEqual(errors, [], 'no page errors');
console.log('✓ build → playtest → publish → verified ranked run → race ghosts');
await browser.close();
