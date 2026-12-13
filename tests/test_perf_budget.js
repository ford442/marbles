/**
 * Perf tooling (docs/RENDER_BACKENDS.md → "Perf budget"): the shared report schema,
 * the budget ratchet that `scripts/bench-levels.mjs --check` applies, the
 * solution cursor `?bench=` drives the marble with, and the governor's
 * first-launch seed.
 */
import assert from 'node:assert/strict';
import { PERF_REPORT_SCHEMA, buildPerfReport, summarize } from '../src/perf/perf-report.js';
import { compareToBudget, emptyBudget, metricsOf, renderMarkdown, updateBudget } from '../scripts/perf-budget.mjs';
import { SolutionCursor, benchOptions } from '../src/perf/bench-mode.ts';
import { seedStepFromBench, tierTableFromRuns, MAX_SEED_STEP } from '../src/perf/tier-seed.js';
import { getAntiAliasingProfile, setAntiAliasingOverride } from '../src/rendering/context-profile.js';

// ── summarize / buildPerfReport ───────────────────────────────────────────
{
    const s = summarize([1, 2, 3, 4, 100]);
    assert.deepEqual([s.p50, s.p95, s.max], [3, 4, 100]);
    assert.deepEqual(summarize([]), { p50: 0, p95: 0, p99: 0, max: 0, mean: 0 });
    const frames = Array.from({ length: 100 }, (_, i) => ({ frameMs: 16, cpuMs: i + 1, drawCalls: 50 }));
    const report = buildPerfReport(frames, { levelId: 'tutorial', tier: 'low' });
    assert.equal(report.schema, PERF_REPORT_SCHEMA);
    assert.equal(report.frames, 100);
    assert.equal(report.cpuMs.p95, 95);
    assert.equal(report.drawCalls?.p95, 50);
    assert.equal(report.gpuMs, null, 'no timer query → null, not zeros');
    const noProbe = buildPerfReport([{ frameMs: 16, cpuMs: 2 }], { levelId: null, tier: 'high' });
    assert.equal(noProbe.drawCalls, null);
}

// ── budget ratchet ────────────────────────────────────────────────────────
{
    // Median draw calls are what the ratchet reads, so a few spike frames must not matter.
    const run = (cpu, draws, levelId = 'm', tier = 'low') => buildPerfReport(
        [...Array(9).fill({ frameMs: 16, cpuMs: cpu, drawCalls: draws }), { frameMs: 16, cpuMs: cpu, drawCalls: draws * 3 }],
        { levelId, tier });
    const budget = updateBudget(emptyBudget(), { renderer: 'swiftshader', runs: [run(4, 100)] });
    assert.deepEqual(budget.maps.m.low, { p95CpuMs: 4, drawCalls: 100 });
    assert.equal(run(4, 100).drawCalls.p95, 100, 'p95 of 10 frames, 1 spike → still the steady value');
    assert.equal(budget.environment, 'swiftshader');
    const check = (cpu, draws, renderer = 'swiftshader') => compareToBudget({ renderer, runs: [run(cpu, draws)] }, budget);

    assert.equal(check(4.4, 110).failed.length, 0, '+10% is inside the 15% tolerance');
    assert.equal(check(4.0, 100).failed.length, 0);
    assert.equal(check(2.0, 50).failed.length, 0, 'getting cheaper never fails');
    assert.equal(check(4.9, 100).failed.length, 1, '+22% CPU (and > 0.5 ms) trips');
    assert.equal(check(4, 130).failed.length, 1, '+30% draw calls trips');
    assert.equal(check(4, 102).failed.length, 0, 'tiny absolute draw-call wobble stays under the floor');

    // A small map's relative jump below the absolute floor is noise, not a regression.
    const tiny = updateBudget(emptyBudget(), { runs: [run(0.8, 100)] });
    assert.equal(compareToBudget({ runs: [run(1.0, 100)] }, tiny).failed.length, 0, '+25% but only +0.2 ms');

    assert.equal(check(4, 100, 'gpu').envMismatch !== null, true, 'real-GPU numbers are not comparable to SwiftShader ones');
    const unseen = compareToBudget({ runs: [run(9, 9, 'other')] }, budget);
    assert.deepEqual([unseen.failed.length, unseen.missing.length], [0, 1], 'a new map warns, it does not fail');

    // --update merges: maps/tiers not in this run keep their baseline.
    const merged = updateBudget(budget, { runs: [run(6, 70, 'z', 'high')] });
    assert.deepEqual(Object.keys(merged.maps), ['m', 'z']);
    assert.deepEqual(metricsOf(run(4, 100)), budget.maps.m.low);

    const md = renderMarkdown(check(9, 100), { renderer: 'swiftshader' });
    assert.match(md, /marbles-perf-table/);
    assert.match(md, /\| m \| low \| 9\.00 \| \+125% ❗/);
    assert.match(md, /1 over budget/);
}

// ── solution cursor / options ─────────────────────────────────────────────
{
    const cursor = new SolutionCursor([{ frames: 3, keys: ['forward'], yawDeg: 0 }, { frames: 2, keys: [], yawDeg: 90 }]);
    assert.equal(cursor.current?.frames, 3);
    cursor.advance(2);
    assert.equal(cursor.current?.frames, 3);
    cursor.advance(1);
    assert.equal(cursor.current?.yawDeg, 90, 'a segment ends after exactly `frames` steps');
    cursor.advance(5);
    assert.equal(cursor.done, true);
    assert.equal(cursor.current, null);
    cursor.reset();
    assert.equal(cursor.done, false);
    assert.equal(benchOptions('?map=x'), null);
    assert.deepEqual(benchOptions('?bench=slalom&seconds=3&warmup=0'), { mapId: 'slalom', seconds: 3, warmupFrames: 0, minFrames: 120, stressParticles: 0 });
    assert.equal(benchOptions('?bench=slalom')?.warmupFrames, 60);
}

// ── governor seed ─────────────────────────────────────────────────────────
{
    const table = { tiers: { low: { p95CpuMs: 3 }, high: { p95CpuMs: 6 } } };
    const seed = (tier, deviceClass) => seedStepFromBench({ tier, deviceClass, targetFrameMs: 18, table });
    assert.equal(seed('low', 'desktop').step, 0, '3 ms on a desktop fits the 9 ms CPU budget');
    assert.equal(seed('high', 'desktop').step, 0);
    assert.ok(seed('high', 'mobile').step > 0, '6 ms × 3 = 18 ms does not');
    assert.ok(seed('high', 'mobile').step <= MAX_SEED_STEP);
    assert.ok(seed('high', 'mobile').step >= seed('low', 'mobile').step, 'a costlier tier never starts shallower');
    assert.equal(seed('ultra', 'mobile').step, 0, 'no data for the tier → no guess');
    assert.equal(seedStepFromBench({ tier: 'low', deviceClass: 'mobile', targetFrameMs: 18, table: { tiers: {} } }).step, 0);
    assert.deepEqual(tierTableFromRuns([
        { tier: 'low', cpuMs: { p95: 2 } }, { tier: 'low', cpuMs: { p95: 4 } }, { tier: 'low', cpuMs: { p95: 9 } },
    ]), { low: { p95CpuMs: 4, maps: 3 } });
}

// ── AA override (the sweep's `?aa=`) ──────────────────────────────────────
{
    assert.equal(getAntiAliasingProfile('low').msaa.enabled, true);
    setAntiAliasingOverride('taa');
    assert.equal(getAntiAliasingProfile('low').taa.enabled, true);
    setAntiAliasingOverride('msaa');
    assert.equal(getAntiAliasingProfile('ultra').msaa.enabled, true);
    setAntiAliasingOverride(null);
    assert.equal(getAntiAliasingProfile('ultra').taa.enabled, true);
}

console.log('perf budget tests passed');
