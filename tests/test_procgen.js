/**
 * Seeded course generator (src/levels/procgen/): the pure half. No physics here;
 * tests/levels/test_procgen.js runs the solvability sweep.
 *
 *   - RNG and trig: fixed streams, independent forks, exactness vs Math.sin/cos
 *   - nothing under procgen/ may use Math.random (or engine-dependent trig)
 *   - grammar: difficulty gates the segment kinds, constraints hold for every seed
 *   - layout: same seed → byte-identical JSON; the golden digests in
 *     tests/fixtures/procgen-layout.json pin the generator (re-record with --update);
 *     maps pass the shared map schema + semantic rules
 *   - repair stages and the daily seed
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import { createRng, deriveSeed } from '../src/levels/procgen/rng.ts';
import { sinCos, sinCosDeg, r2 } from '../src/levels/procgen/trig.ts';
import { planCourse } from '../src/levels/procgen/plan.ts';
import { layoutCourse, courseConstraintProblems } from '../src/levels/procgen/layout.ts';
import { serializeMap, formatJson } from '../src/levels/procgen/format.ts';
import { repairSpec } from '../src/levels/procgen/validate.ts';
import { constraintProblems, emptyFacts, maxGap, jumpRange } from '../src/levels/procgen/constraints.ts';
import { dailySeed, dailyDifficulty, dailyMapId } from '../src/levels/procgen/daily.ts';
import { compileMapSchema, semanticChecks } from '../src/levels/map-rules.js';

console.log('test_procgen.js');

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = path.join(ROOT, 'tests', 'fixtures', 'procgen-layout.json');
const UPDATE = process.argv.includes('--update');
const DIFFICULTIES = [1, 2, 3, 4, 5];
// sfc32 stream of createRng('procgen'), x 1e9: changing it changes every generated course.
const PINNED_STREAM = [816070296, 102523331, 692364174];

// ── RNG ──────────────────────────────────────────────────────────────────────
{
    const a = createRng('seed');
    const b = createRng('seed');
    const xs = Array.from({ length: 50 }, () => a.next());
    assert.deepEqual(xs, Array.from({ length: 50 }, () => b.next()), 'same seed, same stream');
    assert.ok(xs.every((x) => x >= 0 && x < 1), 'next() is in [0, 1)');
    assert.notDeepEqual(xs, Array.from({ length: 50 }, ((r) => () => r.next())(createRng('seed2'))), 'different seed, different stream');
    assert.notEqual(createRng(1).next(), createRng(2).next());
    // Numbers beyond 32 bits still seed distinct streams.
    assert.notEqual(createRng(2 ** 32 + 1).next(), createRng(1).next());

    const parent = createRng('p');
    const f1 = parent.fork('a');
    const before = parent.next();
    const f2 = createRng('p').fork('a');
    assert.equal(f1.next(), f2.next(), 'fork is a pure function of seed and label');
    assert.equal(createRng('p').next(), before, 'forking does not advance the parent');
    assert.notEqual(createRng('p').fork('a').next(), createRng('p').fork('b').next());

    const r = createRng('ranges');
    for (let i = 0; i < 500; i++) {
        const v = r.range(3, 5);
        assert.ok(v >= 3 && v < 5);
        const n = r.int(2, 4);
        assert.ok(Number.isInteger(n) && n >= 2 && n <= 4);
    }
    const hits = [0, 0, 0];
    for (let i = 0; i < 3000; i++) hits[r.weighted([1, 0, 3])]++;
    assert.equal(hits[1], 0, 'zero weight is never drawn');
    assert.ok(hits[2] > hits[0] * 2, 'weights are respected');
    assert.equal(deriveSeed(7, 'x'), deriveSeed(7, 'x'));
    assert.notEqual(deriveSeed(7, 'x'), deriveSeed(7, 'y'));
    // sfc32 stream is pinned: a change here changes every generated course.
    const pin = createRng('procgen');
    assert.deepEqual([pin.next(), pin.next(), pin.next()].map((v) => Math.round(v * 1e9)), PINNED_STREAM, 'pinned RNG stream');
}

// ── trig: engine-independent, and accurate ─────────────────────────────────
{
    for (let deg = -720; deg <= 720; deg += 7.5) {
        const { sin, cos } = sinCosDeg(deg);
        assert.ok(Math.abs(sin - Math.sin((deg * Math.PI) / 180)) < 1e-12, `sin(${deg})`);
        assert.ok(Math.abs(cos - Math.cos((deg * Math.PI) / 180)) < 1e-12, `cos(${deg})`);
    }
    assert.equal(r2(-0.001), 0);
    assert.ok(Object.is(r2(-0.001), 0), 'r2 never returns -0');
    assert.equal(sinCos(0).sin, 0);
}

// ── no Math.random / engine-defined math in the generator ──────────────────
{
    const dir = path.join(ROOT, 'src', 'levels', 'procgen');
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
        const code = fs.readFileSync(path.join(dir, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
        assert.ok(!/Math\.random/.test(code), `${file} must not use Math.random`);
        assert.ok(!/Date\.now|performance\.now/.test(code), `${file} reads no clock`);
        assert.ok(!/[\w)\]] \*\* [\w(]/.test(code), `${file} uses ** (implementation-defined in the last ulp; multiply instead)`);
        if (file !== 'trig.ts') {
            assert.ok(!/Math\.(sin|cos|tan|atan2?|asin|acos|pow|exp|log\d*|hypot|cbrt)\b/.test(code) || file === 'validate.ts', `${file} uses engine-defined math`);
        }
    }
}

// ── grammar ─────────────────────────────────────────────────────────────────
{
    const early = new Set(['gap', 'rail', 'magnet', 'gauntlet', 'branch']);
    for (let seed = 0; seed < 200; seed++) {
        for (const d of DIFFICULTIES) {
            const course = planCourse(seed, d);
            assert.ok(course.segments.length >= 3);
            for (let i = 1; i < course.segments.length; i++) {
                assert.notEqual(course.segments[i].kind, course.segments[i - 1].kind, 'no kind twice in a row');
            }
            for (const s of course.segments) {
                assert.ok(s.tier >= 1 && s.tier <= d, 'tier never exceeds the difficulty');
                if (d === 1) assert.ok(!early.has(s.kind), `difficulty 1 has no ${s.kind}`);
            }
            if (d < 4) assert.ok(course.segments.every((s) => s.kind !== 'magnet'), 'magnet lifts start at difficulty 4');
            assert.deepEqual(planCourse(seed, d), course, 'planning is deterministic');
        }
    }
    // Difficulty 5 eventually uses every kind.
    const kinds = new Set();
    for (let seed = 0; seed < 100; seed++) for (const s of planCourse(seed, 5).segments) kinds.add(s.kind);
    assert.equal(kinds.size, 9, 'all nine segment kinds appear at difficulty 5');
    assert.equal(planCourse(1, 99).difficulty, 5);
    assert.equal(planCourse(1, 0).difficulty, 1);
}

// ── constraints ─────────────────────────────────────────────────────────────
{
    assert.ok(maxGap(0) > 3 && maxGap(0) < 8, `flat gap limit ${maxGap(0)}`);
    assert.ok(maxGap(1) < maxGap(0) && maxGap(-1) > maxGap(0), 'a higher landing shortens, a lower lengthens the allowed gap');
    assert.ok(jumpRange(6, 10, 0) > 12);
    const bad = { ...emptyFacts(), slopes: [0.5], gaps: [{ gap: 20, dy: 0 }], landings: [3], corridors: [1] };
    assert.equal(constraintProblems(bad).length, 4);
    assert.deepEqual(constraintProblems(emptyFacts()), []);
}

// ── layout, schema, digests ─────────────────────────────────────────────────
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const digests = {};
{
    const ajv = compileMapSchema(Ajv, JSON.parse(fs.readFileSync(path.join(ROOT, 'assets', 'schemas', 'map-schema.json'), 'utf8')));
    const handlers = JSON.parse(fs.readFileSync(path.join(ROOT, 'assets', 'schemas', 'zone-handlers.json'), 'utf8')).handlers;
    for (let seed = 0; seed < 40; seed++) {
        for (const d of DIFFICULTIES) {
            const laid = layoutCourse(planCourse(seed, d));
            const text = serializeMap(laid.map);
            assert.equal(serializeMap(layoutCourse(planCourse(seed, d)).map), text, `seed ${seed}/d${d}: byte-identical on re-layout`);
            assert.deepEqual(courseConstraintProblems(laid), [], `seed ${seed}/d${d}: grammar constraints`);
            const schemaErrors = ajv(JSON.parse(text));
            assert.deepEqual(schemaErrors, [], `seed ${seed}/d${d}: map schema`);
            const sem = semanticChecks(JSON.parse(text), handlers);
            assert.deepEqual(sem.errors.concat(sem.warnings), [], `seed ${seed}/d${d}: semantic checks`);
            assert.ok(!/NaN|Infinity|null/.test(text), `seed ${seed}/d${d}: finite numbers only`);
            assert.ok(laid.map.zones.length > 0 && laid.map.goal && laid.map.spawn && laid.map.bounds);
            // Every collider-bearing zone sits inside the declared bounds (the harness checks this on real colliders too).
            if (seed < 8) digests[`${seed}:${d}`] = sha(text);
        }
    }
    // A different seed (or difficulty) gives a different course.
    assert.notEqual(serializeMap(layoutCourse(planCourse(1, 3)).map), serializeMap(layoutCourse(planCourse(2, 3)).map));
    assert.notEqual(serializeMap(layoutCourse(planCourse(1, 3)).map), serializeMap(layoutCourse(planCourse(1, 4)).map));
    assert.equal(layoutCourse(planCourse(42, 3)).map.id, 'gen_d3_s42');

    if (UPDATE) {
        fs.mkdirSync(path.dirname(FIXTURE), { recursive: true });
        fs.writeFileSync(FIXTURE, `${JSON.stringify({ note: 'sha256 of serializeMap(layoutCourse(planCourse(seed, difficulty)).map), keyed seed:difficulty', digests }, null, 2)}\n`);
        console.log(`  re-recorded ${path.relative(ROOT, FIXTURE)}`);
    } else {
        const golden = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')).digests;
        for (const [key, digest] of Object.entries(digests)) {
            assert.equal(digest, golden[key], `layout digest for seed:difficulty ${key} changed (re-record with node --experimental-strip-types tests/test_procgen.js --update if intended)`);
        }
    }
}

// ── formatter ───────────────────────────────────────────────────────────────
{
    const text = formatJson({ a: [1, 2, 3], b: { c: [] }, d: [{ x: 1 }] });
    assert.equal(JSON.stringify(JSON.parse(text)), '{"a":[1,2,3],"b":{"c":[]},"d":[{"x":1}]}');
    assert.ok(text.includes('[1, 2, 3]'));
}

// ── repair stages ───────────────────────────────────────────────────────────
{
    const spec = { kind: 'gap', seed: 99, tier: 4 };
    const one = repairSpec(spec, 1);
    assert.equal(one.kind, 'gap');
    assert.equal(one.tier, 4);
    assert.notEqual(one.seed, spec.seed, 'first repair re-seeds');
    const two = repairSpec(spec, 2);
    assert.equal(two.tier, 3, 'second repair eases the tier');
    const three = repairSpec(spec, 3);
    assert.equal(three.kind, 'straight', 'last resort is a plain straight');
    assert.deepEqual(repairSpec(spec, 2), two, 'repairs are deterministic');
}

// ── daily seed ──────────────────────────────────────────────────────────────
{
    const a = await dailySeed('2026-12-13', 'salt-a');
    assert.equal(a, await dailySeed('2026-12-13', 'salt-a'));
    assert.notEqual(a, await dailySeed('2026-12-14', 'salt-a'), 'a new day, a new seed');
    assert.notEqual(a, await dailySeed('2026-12-13', 'salt-b'), 'the salt matters');
    assert.ok(Number.isInteger(a) && a >= 0 && a < 2 ** 32);
    // The same vector is pinned in backend/tests/test_daily.py (HMAC-SHA-256, first 4 bytes, big-endian).
    assert.equal(await dailySeed('2026-12-13', 'test-salt'), 274360001);
    assert.equal(dailyDifficulty('2026-12-13'), 5, 'Sundays are difficulty 5');
    assert.equal(dailyMapId('2026-12-13'), 'daily_20261213');
    await assert.rejects(() => dailySeed('13/12/2026', 'salt'), /date/);
    await assert.rejects(() => dailySeed('2026-12-13', ''), /salt/);
}

console.log(`✓ procgen: rng, trig, grammar, ${Object.keys(digests).length} pinned layouts, schema + constraints over 200 courses`);
