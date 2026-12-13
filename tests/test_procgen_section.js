/**
 * Editor "Generate section": a generated stretch between two anchors.
 *   - pure + deterministic (same request, same zones),
 *   - respects the grammar constraints (slope ≤ 0.3, landings, gap envelope),
 *   - lands exactly on B and the autopilot drives A → B on a real headless world,
 *   - impossible requests (too close, too steep, uphill) return a reason, not a broken section.
 */
import assert from 'node:assert/strict';
import { generateSection, headingToward, sectionAnchor, MIN_SECTION_DISTANCE } from '../src/levels/procgen/section.ts';
import { sinCosDeg, r2 } from '../src/levels/procgen/trig.ts';
import { serializeMap } from '../src/levels/procgen/format.ts';
import { MAX_SLOPE } from '../src/levels/procgen/constraints.ts';
import { mapToRuntimeLevel } from '../src/levels/map-normalize.js';
import { buildHeadlessLevel } from '../src/game/headless/headless-level.js';
import { autopilotSolve, staticChecks } from '../src/game/headless/level-checks.js';

console.log('test_procgen_section.js');

// Heading: the 15° multiple nearest the direction.
assert.equal(headingToward(0, 10), 0);
assert.equal(headingToward(10, 0), 90);
assert.equal(headingToward(-10, 0), 270);
assert.equal(headingToward(0, -10), 180);
assert.equal(headingToward(10, 10), 45);

// Anchors: ramp ends, box top faces, everything else is not track.
assert.deepEqual(sectionAnchor({ type: 'ramp', from: [0, 1, 2], to: [3, 4, 5] }, 'exit'), [3, 4, 5]);
assert.deepEqual(sectionAnchor({ type: 'ramp', from: [0, 1, 2], to: [3, 4, 5] }, 'entry'), [0, 1, 2]);
assert.deepEqual(sectionAnchor({ type: 'box', pos: [1, 2, 3], size: [4, 2, 4] }, 'exit'), [1, 3, 3]);
assert.equal(sectionAnchor({ type: 'goal', pos: [0, 0, 0] }, 'exit'), null);
assert.equal(sectionAnchor(null, 'entry'), null);

// Impossible requests explain themselves.
{
    const close = generateSection({ from: [0, 0, 0], to: [0, 0, MIN_SECTION_DISTANCE - 1], seed: 1, difficulty: 2 });
    assert.equal(close.ok, false);
    assert.match(close.problems[0], /at least/);
    const steep = generateSection({ from: [0, 20, 0], to: [0, 0, 20], seed: 1, difficulty: 2 });
    assert.equal(steep.ok, false);
    assert.match(steep.problems[0], /below A/);
    const uphill = generateSection({ from: [0, 0, 0], to: [0, 10, 30], seed: 1, difficulty: 2 });
    assert.equal(uphill.ok, false);
    assert.match(uphill.problems[0], /above A/);
}

const strip = (r) => JSON.stringify(r);

// Deterministic, and the seed matters.
{
    const req = { from: [0, 0, 0], to: [10, -6, 70], seed: 9, difficulty: 3 };
    const a = generateSection(req);
    assert.ok(a.ok, a.problems.join('; '));
    assert.equal(strip(generateSection({ ...req })), strip(a));
    const variants = new Set([1, 2, 3, 4, 5, 6].map((s) => strip(generateSection({ ...req, seed: s }).zones)));
    assert.ok(variants.size > 1, 'different seeds give different sections');
    const last = a.zones.at(-1);
    assert.deepEqual(last.to, [10, -6, 70], 'the closing ramp lands exactly on B');
    assert.deepEqual(a.route.at(-1).at, [10, 70]);
}

/** A map holding only the section, with pads before A and after B, for the autopilot. */
function sectionMap(from, to, result, id) {
    const { sin, cos } = sinCosDeg(result.yaw);
    const back = [r2(from[0] - sin * 10), from[1], r2(from[2] - cos * 10)];
    const dx = to[0] - from[0];
    const dz = to[2] - from[2];
    const len = Math.sqrt(dx * dx + dz * dz);
    const far = [r2(to[0] + (dx / len) * 14), to[1], r2(to[2] + (dz / len) * 14)];
    const goal = [r2(to[0] + (dx / len) * 8), r2(to[1] + 1.5), r2(to[2] + (dz / len) * 8)];
    const pad = (a, b) => ({ type: 'ramp', from: a, to: b, width: 10, thickness: 1, material: 'concrete', color: [0.3, 0.3, 0.4] });
    const zones = [pad(back, [from[0], from[1], from[2]]), ...result.zones, pad(to, far)];
    const xs = [back[0], far[0], ...zones.flatMap((z) => [z.from?.[0], z.to?.[0], ...(z.path ?? []).map((p) => p[0]), z.pos?.[0]].filter((v) => v !== undefined))];
    const zs = [back[2], far[2], ...zones.flatMap((z) => [z.from?.[2], z.to?.[2], ...(z.path ?? []).map((p) => p[2]), z.pos?.[2]].filter((v) => v !== undefined))];
    const ys = zones.flatMap((z) => [z.from?.[1], z.to?.[1], ...(z.path ?? []).map((p) => p[1]), z.pos?.[1]].filter((v) => v !== undefined));
    return {
        id, schemaVersion: 2, name: id, version: '1.0.0', author: 'test', zones,
        spawn: [r2(back[0] + sin * 5), back[1] + 0.8, r2(back[2] + cos * 5)],
        goal: { pos: goal, size: [5, 4, 5] },
        bounds: {
            min: [Math.min(...xs) - 20, Math.min(...ys) - 20, Math.min(...zs) - 20],
            max: [Math.max(...xs) + 20, Math.max(...ys) + 40, Math.max(...zs) + 20],
        },
        camera: { mode: 'follow', height: 12, offset: -20 },
    };
}

// A sweep of anchor pairs: the autopilot must drive A → B in every accepted section.
const PAIRS = [
    [[0, 0, 0], [0, -4, 60]],
    [[0, 0, 0], [30, -8, 70]],
    [[5, 2, -3], [-35, -6, 55]],
    [[0, 0, 0], [60, -10, -10]],
    [[0, 0, 0], [0, 0, 45]],
];
let accepted = 0;
const kinds = new Set();
let driven = 0;
const failures = [];
for (let difficulty = 1; difficulty <= 5; difficulty++) {
    for (const [pairIndex, [from, to]] of PAIRS.entries()) {
        for (let seed = 1; seed <= 3; seed++) {
            const res = generateSection({ from, to, seed, difficulty });
            if (!res.ok) continue;
            accepted++;
            for (const sp of res.specs) kinds.add(sp.kind);
            for (const z of res.zones) {
                if (z.type === 'ramp') {
                    const rise = Math.abs(z.to[1] - z.from[1]);
                    const run = Math.sqrt((z.to[0] - z.from[0]) ** 2 + (z.to[2] - z.from[2]) ** 2);
                    assert.ok(run === 0 || rise / run <= MAX_SLOPE + 0.02, `slope of ramp ${JSON.stringify(z)}`);
                }
            }
            const map = sectionMap(from, to, res, `sec_${difficulty}_${pairIndex}_${seed}`);
            const level = mapToRuntimeLevel(JSON.parse(serializeMap(map)), 'json');
            const game = await buildHeadlessLevel(level);
            assert.deepEqual(staticChecks(game, level), [], `static checks ${map.id}`);
            const out = autopilotSolve(await buildHeadlessLevel(level), level, {
                waypoints: res.route.map((l) => ({ at: l.at, ...(l.speed ? { speed: l.speed } : {}), ...(l.jump !== undefined ? { jump: l.jump } : {}), ...(l.radius !== undefined ? { radius: l.radius } : {}) })),
                maxSpeed: 8.5,
                maxSteps: 5400,
            });
            if (out.reached) driven++;
            else failures.push(`${map.id} (${res.specs.map((s) => s.kind).join('+') || 'direct'})`);
        }
    }
}
console.log(`  ${accepted} sections accepted, ${driven} driven A → B (kinds: ${[...kinds].sort().join(', ')})`);
assert.ok(kinds.size >= 5, 'sections use a variety of segment kinds');
assert.ok(accepted >= 50, `most requests are feasible (${accepted}/75)`);
assert.equal(failures.length, 0, `autopilot failed: ${failures.join(', ')}`);
console.log('  ok');

// The editor stamps a whole section as one undo step.
{
    const { cmdStampZones } = await import('../src/editor/map-commands.ts');
    const { createEmptyMap, MapDocument } = await import('../src/editor/map-document.ts');
    const map = createEmptyMap();
    const res = generateSection({ from: [0, 0, 0], to: [0, -4, 60], seed: 3, difficulty: 3 });
    assert.ok(res.ok);
    const doc = new MapDocument(map);
    const before = map.zones.length;
    doc.execute(cmdStampZones(map, res.zones, 'Generate section'));
    assert.equal(map.zones.length, before + res.zones.length);
    doc.undo();
    assert.equal(map.zones.length, before, 'one undo removes the whole section');
    doc.redo();
    assert.equal(map.zones.length, before + res.zones.length);
    console.log('  editor stamp is one undo step');
}
