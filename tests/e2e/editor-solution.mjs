/**
 * Editor → publish solution, end to end in the browser: build a map with the
 * gameplay primitives (boost_pad, magnet, rail, teleporter) in the map editor,
 * play a "Record solution" ranked playtest (inputs scripted from the
 * autopilot's route), and require the Node verifier to accept the track the
 * editor recorded, at the same step. That track is what Publish sends.
 *
 *   npm run dev &
 *   BASE_URL=http://localhost:5173/marbles/ node --experimental-strip-types --no-warnings tests/e2e/editor-solution.mjs
 */
import { chromium } from 'playwright';
import { createEmptyMap, serializeMap, syncGoalsFromZones } from '../../src/editor/map-document.ts';
import { checkMapWinnable } from '../../src/editor/autopilot-check.ts';
import { decodeInputTrackString, trackSteps } from '../../src/game/ranked/input-track.ts';
import { verifyRun } from '../../server/verify-run.ts';

const extra = [
  { type: 'goal', pos: { x: 0, y: -1.75, z: 10 } },
  { type: 'boost_pad', pos: [0, -1.75, -4], strength: 6 },
  { type: 'magnet', pos: [16, 0, 0], strength: 10, radius: 4 },
  { type: 'rail', path: [[-15, 1, -10], [-15, 1, 10]], speed: 6 },
  { type: 'teleporter', pos: [15, 0, 15], exit: [-15, 0, 15] },
];
const map = createEmptyMap();
map.schemaVersion = 2;
map.zones.push(...extra);
syncGoalsFromZones(map);
const payload = serializeMap(map);
const report = await checkMapWinnable(payload);
if (!report.track) throw new Error('autopilot found no route: ' + report.reason);
const steps = [...trackSteps(decodeInputTrackString(report.track))];
console.log('node autopilot steps', steps.length);

const browser = await chromium.launch({ headless: true, ...(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}) });
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const url = new URL(process.env.BASE_URL || 'http://localhost:5173/');
url.searchParams.set('editor', '1');
url.searchParams.set('rankedScript', '1');
await page.goto(url.href);
await page.waitForFunction(() => window.game?.mapEditor?.isActive, null, { timeout: 90000 });
await page.evaluate(async ({ zones, steps }) => {
  window.__marblesRankedInput = (i) => steps[i] ?? null;
  const ed = window.game.mapEditor;
  ed.map.schemaVersion = 2;
  for (const z of zones) ed.map.zones.push(z);
  await ed.rebuildPreview();
  await ed.playtest({ record: true });
}, { zones: extra, steps });
await page.waitForFunction(() => window.game.mapEditor.solution?.source === 'playtest', null, { timeout: 120000 });
const sol = await page.evaluate(() => window.game.mapEditor.solution);
const verdict = await verifyRun({ map: JSON.parse(JSON.stringify(payload)), marbleId: sol.marbleId, inputs: sol.inputs, claimedSteps: sol.claimedSteps });
console.log(JSON.stringify({ browserSteps: sol.claimedSteps, marble: sol.marbleId, verifier: verdict.ok ? `ok at ${verdict.steps}` : verdict.reason, errors: errors.slice(0, 3) }));
await browser.close();
process.exit(verdict.ok && !errors.length ? 0 : 1);
