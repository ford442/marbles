/**
 * Generator sweep: 200 seeds per difficulty (override with PROCGEN_SEEDS) go
 * through the full validation loop (src/levels/procgen/validate.ts). At least
 * 95% per difficulty must reach a valid, solved map within the repair budget
 * (3 repair passes), and every accepted map is re-checked here on fresh
 * worlds exactly as `level:lab` would: static checks, the no-input smoke, and
 * the recorded solution replay (par drift + goal).
 *
 * The seeds are spread over worker threads; each worker owns its own Rapier.
 */
import assert from 'node:assert/strict';
import os from 'node:os';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import Ajv from 'ajv';
import fs from 'node:fs';
import { compileMapSchema, semanticChecks } from '../../src/levels/map-rules.js';
import { ROOT } from './level-sources.js';

const DIFFICULTIES = [1, 2, 3, 4, 5];
const SEEDS = Number(process.env.PROCGEN_SEEDS) || 200;
const MIN_OK = 0.95;
const MAX_REPAIRS = 3;

/** Generate and independently re-check one (seed, difficulty). */
async function runOne(seed, difficulty, checks) {
    const { generateCourse } = await import('../../src/levels/procgen/validate.ts');
    const { serializeMap } = await import('../../src/levels/procgen/format.ts');
    const { mapToRuntimeLevel } = await import('../../src/levels/map-normalize.js');
    const { buildHeadlessLevel } = await import('../../src/game/headless/headless-level.js');
    const { staticChecks, reachabilitySmoke, replaySolution, solutionProblems } = await import('../../src/game/headless/level-checks.js');

    // The careful/bold probe styles triple the cost: a quarter of the seeds (all with PROCGEN_PROBES=all) run them.
    const probes = process.env.PROCGEN_PROBES === 'all' || seed % 4 === 0;
    const result = await generateCourse(seed, difficulty, { probes });
    const row = { seed, difficulty, ok: result.ok, repairs: result.repairs, reasons: result.reasons, problems: [], kinds: result.course.segments.map((s) => s.kind), time: result.timeSec };
    if (!result.ok) return row;
    const text = serializeMap(result.map);
    const map = JSON.parse(text);
    row.problems.push(...checks.schema(map));
    const sem = semanticChecks(map, checks.handlers);
    row.problems.push(...sem.errors, ...sem.warnings);
    const level = mapToRuntimeLevel(map, 'json');
    row.problems.push(...staticChecks(await buildHeadlessLevel(level), level));
    row.problems.push(...reachabilitySmoke(await buildHeadlessLevel(level), level).problems);
    const replay = replaySolution(await buildHeadlessLevel(level), level);
    row.problems.push(...solutionProblems(replay, level));
    if (!map.solution?.inputs?.length) row.problems.push('no recorded solution');
    // Byte-identical regeneration.
    if (seed % 25 === 0) {
        const again = await generateCourse(seed, difficulty, { probes });
        if (serializeMap(again.map) !== text) row.problems.push('regeneration is not byte-identical');
    }
    return row;
}

function loadChecks() {
    const schema = JSON.parse(fs.readFileSync(`${ROOT}/assets/schemas/map-schema.json`, 'utf8'));
    const handlers = JSON.parse(fs.readFileSync(`${ROOT}/assets/schemas/zone-handlers.json`, 'utf8')).handlers;
    return { schema: compileMapSchema(Ajv, schema), handlers };
}

if (!isMainThread) {
    const checks = loadChecks();
    const rows = [];
    for (const [seed, difficulty] of workerData.jobs) rows.push(await runOne(seed, difficulty, checks));
    parentPort.postMessage(rows);
} else {
    console.log('test_procgen.js (sweep)');
    const jobs = [];
    // Interleave difficulties so every worker gets a similar mix of cheap and expensive courses.
    for (let seed = 0; seed < SEEDS; seed++) for (const d of DIFFICULTIES) jobs.push([seed, d]);
    const workers = Math.max(1, Math.min(os.availableParallelism?.() ?? 2, 4));
    const slices = Array.from({ length: workers }, () => []);
    jobs.forEach((job, i) => slices[i % workers].push(job));
    const started = Date.now();
    const rows = (await Promise.all(slices.map((jobs) => new Promise((resolve, reject) => {
        const w = new Worker(new URL(import.meta.url), { workerData: { jobs } });
        w.once('message', resolve);
        w.once('error', reject);
        w.once('exit', (code) => code && reject(new Error(`worker exited with ${code}`)));
    })))).flat();

    const failures = [];
    for (const d of DIFFICULTIES) {
        const mine = rows.filter((r) => r.difficulty === d);
        const ok = mine.filter((r) => r.ok);
        const hist = {};
        for (const r of ok) hist[r.repairs] = (hist[r.repairs] ?? 0) + 1;
        const rate = ok.length / mine.length;
        console.log(`  difficulty ${d}: ${ok.length}/${mine.length} valid (${(rate * 100).toFixed(1)}%), repair passes ${JSON.stringify(hist)}`);
        if (rate < MIN_OK) failures.push(`difficulty ${d}: only ${(rate * 100).toFixed(1)}% of ${mine.length} seeds reached a valid map (need ${MIN_OK * 100}%)`);
        for (const r of ok) {
            if (r.repairs > MAX_REPAIRS) failures.push(`seed ${r.seed}/d${d}: needed ${r.repairs} repair passes (max ${MAX_REPAIRS})`);
            for (const p of r.problems) failures.push(`seed ${r.seed}/d${d}: ${p}`);
        }
        const rejected = mine.filter((r) => !r.ok).slice(0, 3);
        for (const r of rejected) console.log(`    rejected seed ${r.seed}: ${r.reasons.slice(0, 2).join('; ')}`);
    }
    // Every grammar production is exercised somewhere in the accepted set.
    const used = new Set(rows.filter((r) => r.ok).flatMap((r) => r.kinds));
    for (const kind of ['straight', 'turn', 'drop', 'halfpipe', 'gap', 'rail', 'magnet', 'gauntlet', 'branch']) {
        if (!used.has(kind)) failures.push(`no accepted course used a ${kind} segment`);
    }
    // Seed 42 / difficulty 3 is the documented acceptance example.
    const example = rows.find((r) => r.seed === 42 && r.difficulty === 3);
    if (example && !example.ok) failures.push(`the documented example (seed 42, difficulty 3) is rejected: ${example.reasons.join('; ')}`);

    if (failures.length) {
        console.error(failures.slice(0, 20).map((f) => `✗ ${f}`).join('\n'));
        process.exit(1);
    }
    assert.ok(rows.length === SEEDS * DIFFICULTIES.length);
    console.log(`✓ ${rows.length} generated courses (${SEEDS} seeds × ${DIFFICULTIES.length} difficulties) in ${((Date.now() - started) / 1000).toFixed(0)} s on ${workers} workers`);
}
