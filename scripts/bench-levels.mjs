#!/usr/bin/env node
/**
 * Frame-time benchmark of the shipped levels (CI perf budget).
 *
 *   npm run build
 *   npm run bench:levels                       # every manifest map, tiers low+high, SwiftShader (CI-comparable)
 *   npm run bench:levels -- --gpu              # real GPU (local); skips the SwiftShader flags
 *   npm run bench:levels -- --maps tutorial,slalom --tiers low,medium,high,ultra --seconds 10
 *   npm run bench:levels -- --check            # + fail if p95 CPU or median draw calls grew >15% over scripts/perf-budget.json
 *   npm run bench:levels -- --update           # re-record the baseline for the maps/tiers measured
 *   npm run bench:levels -- --shard 2/4        # a quarter of the maps (CI fans out); --from a.json,b.json merges shards
 *   npm run bench:levels -- --stress-particles 70 --check   # keep +70 particles in view: the budget must trip (acceptance demo)
 *   npm run bench:levels -- --dist some/outDir # bench another build (e.g. an experiment) instead of dist/
 *   npm run bench:levels -- --sweep            # context-profile sweep (see docs/RENDER_BACKENDS.md)
 *
 * Each map × tier opens `?bench=<map>&seconds=N` (src/perf/bench-mode.ts) in a fresh
 * Chromium context with the tier saved to settings and the auto-quality governor
 * locked off, then collects `window.benchResult`. Output: bench/results.json,
 * plus --markdown <file> for the PR comment. --url <base> benches an already
 * running server instead of starting `vite preview` on dist/.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { compareToBudget, emptyBudget, renderMarkdown, updateBudget } from './perf-budget.mjs';
import { tierTableFromRuns } from '../src/perf/tier-seed.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUDGET_PATH = path.join(ROOT, 'scripts', 'perf-budget.json');

const { values: argv, flags } = parseArgs(process.argv.slice(2));
const seconds = Number(argv.seconds ?? 8);
const tiers = (argv.tiers ?? 'low,high').split(',');
const repeat = Math.max(1, Number(argv.repeat ?? 1));
const useGpu = flags.has('gpu');
const renderer = useGpu ? 'gpu' : 'swiftshader';
const out = path.resolve(ROOT, argv.out ?? 'bench/results.json');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'assets', 'manifest.json'), 'utf8'));
const allMaps = Object.keys(manifest.maps);
let maps = argv.maps ? argv.maps.split(',') : allMaps;
for (const id of maps) if (!allMaps.includes(id)) fail(`unknown map "${id}"`);
if (argv.shard) {
    // `--shard 2/4`: every 4th map starting at the 2nd, so CI can fan the matrix out over runners.
    const [index, total] = argv.shard.split('/').map(Number);
    if (!(index >= 1 && index <= total)) fail(`bad --shard ${argv.shard}`);
    maps = maps.filter((_, i) => i % total === index - 1);
}

/** Chromium flags: deterministic software GL in CI, the real GPU with --gpu. */
const launchArgs = useGpu
    ? ['--ignore-gpu-blocklist']
    : ['--use-angle=swiftshader', '--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];

/** Variants of the context profile to try with --sweep (dev URL overrides + saved settings). */
const SWEEP = [
    { name: 'baseline', query: {}, graphics: {} },
    { name: 'aa=msaa', query: { aa: 'msaa' }, graphics: {} },
    { name: 'aa=taa', query: { aa: 'taa' }, graphics: {} },
    { name: 'desync=on', query: { glDesynchronized: '1' }, graphics: {} },
    { name: 'desync=off', query: { glDesynchronized: '0' }, graphics: {} },
    { name: 'power=low-power', query: { glPowerPreference: 'low-power' }, graphics: {} },
    { name: 'power=high-performance', query: { glPowerPreference: 'high-performance' }, graphics: {} },
    { name: 'scale=0.75', query: {}, graphics: { renderScale: 0.75 } },
    { name: 'scale=1.0', query: {}, graphics: { renderScale: 1 } },
    { name: 'scale=1.5', query: {}, graphics: { renderScale: 1.5 } },
];

/** `--from a.json,b.json`: merge earlier results (CI shards) instead of benchmarking. */
const merged = argv.from ? argv.from.split(',').map((f) => JSON.parse(fs.readFileSync(path.resolve(ROOT, f), 'utf8'))) : null;

let server = null;
let base = argv.url;
if (!base && !merged) {
    const dist = path.resolve(ROOT, argv.dist ?? 'dist');
    if (!fs.existsSync(path.join(dist, 'index.html'))) fail(`${path.relative(ROOT, dist)}/ is missing: run \`npm run build\` first (or pass --url)`);
    const { preview } = await import('vite');
    server = await preview({ root: ROOT, logLevel: 'error', build: { outDir: dist }, preview: { port: 0, host: '127.0.0.1', open: false } });
    const addr = server.httpServer.address();
    base = `http://127.0.0.1:${addr.port}${server.config.base}`;
}

const browser = merged ? null : await chromium.launch({ headless: true, args: launchArgs, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
const runs = merged ? merged.flatMap((m) => m.runs) : [];
// A later run of the same map x tier (a retry shard) supersedes an earlier failure.
const failures = merged
    ? merged.flatMap((m) => m.failures ?? []).filter((f) => !runs.some((r) => r.levelId === f.mapId && r.tier === f.tier))
    : [];
try {
    if (merged) { /* nothing to run */ }
    else if (flags.has('sweep')) await runSweep();
    else await runMatrix();
} finally {
    await browser?.close();
    await server?.close();
}

fs.mkdirSync(path.dirname(out), { recursive: true });
const results = {
    schema: 'marbles.bench-results/1', createdAt: new Date().toISOString(),
    renderer: merged?.[0]?.renderer ?? renderer, seconds, tiers, base: base ?? null, runs, failures,
};
fs.writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`);
console.log(`wrote ${path.relative(ROOT, out)} (${runs.length} runs, ${failures.length} failures)`);

if (flags.has('sweep')) {
    printSweep();
    process.exit(failures.length ? 1 : 0);
}

const budget = fs.existsSync(BUDGET_PATH) ? JSON.parse(fs.readFileSync(BUDGET_PATH, 'utf8')) : emptyBudget();
if (flags.has('update')) {
    if (failures.length) fail('refusing to --update with failed runs');
    fs.writeFileSync(BUDGET_PATH, `${JSON.stringify(updateBudget(budget, results), null, 2)}\n`);
    console.log(`updated ${path.relative(ROOT, BUDGET_PATH)}`);
    // The governor's first-launch guess: median p95 CPU per tier over *every* baselined map.
    const next = JSON.parse(fs.readFileSync(BUDGET_PATH, 'utf8'));
    const all = Object.entries(next.maps).flatMap(([levelId, byTier]) => Object.entries(byTier)
        .map(([tier, m]) => ({ levelId, tier, cpuMs: { p95: m.p95CpuMs } })));
    const tierPath = path.join(ROOT, 'src', 'perf', 'tier-bench.json');
    fs.writeFileSync(tierPath, `${JSON.stringify({ environment: next.environment, tiers: tierTableFromRuns(all) }, null, 2)}\n`);
    console.log(`updated ${path.relative(ROOT, tierPath)}`);
    process.exit(0);
}
const cmp = compareToBudget(results, budget);
const markdown = renderMarkdown(cmp, { tolerance: budget.tolerance, renderer: results.renderer, failures });
if (argv.markdown) fs.writeFileSync(path.resolve(ROOT, argv.markdown), `${markdown}\n`);
for (const r of cmp.rows) {
    const c = r.metrics.p95CpuMs;
    const d = r.metrics.drawCalls;
    console.log(`${r.status === 'fail' ? '✗' : r.status === 'new' ? '+' : 'ok'} ${r.mapId} [${r.tier}] cpu p95 ${c?.now.toFixed(2)}ms` +
        `${c?.was != null ? ` (base ${c.was})` : ''}  draws p50 ${d?.now}${d?.was != null ? ` (base ${d.was})` : ''}`);
}
if (flags.has('check')) {
    if (cmp.envMismatch) fail(cmp.envMismatch);
    // A shard that crashed before writing results must not read as "within budget".
    const seen = new Set([...runs, ...failures].map((r) => `${r.levelId ?? r.mapId}/${r.tier}`));
    const absent = maps.flatMap((m) => tiers.map((t) => `${m}/${t}`)).filter((k) => !seen.has(k));
    if (absent.length) fail(`no result for ${absent.length} map×tier run(s): ${absent.slice(0, 6).join(', ')}${absent.length > 6 ? ', …' : ''}`);
    if (cmp.failed.length) fail(`${cmp.failed.length} map×tier run(s) over the perf budget (run with --update only if the cost is intended)`);
    if (failures.length) fail(`${failures.length} bench run(s) failed`);
    if (flags.has('strict') && cmp.missing.length) fail(`${cmp.missing.length} run(s) have no baseline; run --update`);
    console.log('perf budget ok');
} else if (failures.length) process.exit(1);

async function benchOnce(mapId, tier, { query = {}, graphics = {} } = {}) {
    const context = await browser.newContext({ viewport: { width: 480, height: 270 } });
    const page = await context.newPage();
    const settings = { graphics: { quality: tier, performanceMode: 'locked', ...graphics } };
    await page.addInitScript((s) => {
        try { localStorage.setItem('marbles3d_settings', JSON.stringify(s)); } catch { /* storage disabled */ }
    }, settings);
    const url = new URL(base);
    url.searchParams.set('bench', mapId);
    url.searchParams.set('seconds', String(seconds));
    if (argv['stress-particles']) url.searchParams.set('stressParticles', argv['stress-particles']);
    if (argv['min-frames']) url.searchParams.set('minFrames', argv['min-frames']);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    try {
        await page.goto(url.toString());
        await page.waitForFunction(() => window.benchDone === true, null, { timeout: (seconds * 4 + 120) * 1000, polling: 500 });
        const { result, error } = await page.evaluate(() => ({ result: window.benchResult, error: window.benchError }));
        if (error || !result) throw new Error(error || errors[0] || 'no result');
        return result;
    } finally {
        await context.close();
    }
}

/** Best (lowest p95 CPU) of `repeat` runs: wall-clock noise only ever adds time. */
async function benchBest(mapId, tier, variant) {
    let best = null;
    for (let i = 0; i < repeat; i++) {
        const r = await benchOnce(mapId, tier, variant);
        if (!best || r.cpuMs.p95 < best.cpuMs.p95) best = r;
    }
    return best;
}

async function runMatrix() {
    for (const mapId of maps) {
        for (const tier of tiers) {
            try {
                const r = await benchBest(mapId, tier);
                runs.push(r);
                console.log(`· ${mapId} [${tier}] ${r.frames} frames, cpu p50/p95/p99 ${r.cpuMs.p50}/${r.cpuMs.p95}/${r.cpuMs.p99} ms`);
            } catch (e) {
                failures.push({ mapId, tier, error: e.message });
                console.error(`✗ ${mapId} [${tier}] ${e.message}`);
            }
        }
    }
}

async function runSweep() {
    const mapIds = argv.maps ? maps : ['tutorial', 'slalom', 'quantum_core'].filter((m) => allMaps.includes(m));
    for (const mapId of mapIds) {
        for (const tier of tiers) {
            for (const variant of SWEEP) {
                try {
                    const r = await benchBest(mapId, tier, variant);
                    r.variant = variant.name;
                    runs.push(r);
                    console.log(`· ${mapId} [${tier}] ${variant.name}: cpu p95 ${r.cpuMs.p95} ms, render p95 ${r.renderMs.p95} ms, gpu ${r.gpuMs?.p95 ?? 'n/a'}`);
                } catch (e) {
                    failures.push({ mapId, tier, variant: variant.name, error: e.message });
                    console.error(`✗ ${mapId} [${tier}] ${variant.name}: ${e.message}`);
                }
            }
        }
    }
}

function printSweep() {
    console.log(`\n| map | tier | variant | cpu p95 ms | render p95 ms | gpu p95 ms | draws p95 | frames |\n|---|---|---|---:|---:|---:|---:|---:|`);
    for (const r of runs) {
        console.log(`| ${r.levelId} | ${r.tier} | ${r.variant} | ${r.cpuMs.p95} | ${r.renderMs.p95} | ${r.gpuMs?.p95 ?? 'n/a'} | ${r.drawCalls?.p95 ?? 'n/a'} | ${r.frames} |`);
    }
}

function parseArgs(list) {
    const values = {};
    const flags = new Set();
    const withValue = new Set(['seconds', 'tiers', 'maps', 'out', 'url', 'markdown', 'repeat', 'shard', 'from', 'min-frames', 'dist', 'stress-particles']);
    for (let i = 0; i < list.length; i++) {
        const a = list[i];
        if (!a.startsWith('--')) fail(`unexpected argument ${a}`);
        const name = a.slice(2);
        if (withValue.has(name)) values[name] = list[++i];
        else flags.add(name);
    }
    return { values, flags };
}

function fail(msg) {
    console.error(`✗ ${msg}`);
    process.exit(1);
}
