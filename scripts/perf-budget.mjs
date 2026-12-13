/**
 * Perf budget ratchet — the comparison half of scripts/bench-levels.mjs.
 *
 * `scripts/perf-budget.json` records, per map and quality tier, the baseline
 * p95 CPU frame time and p95 draw calls measured by `?bench=<map>`. A run
 * fails when either metric grows more than `tolerance` (15 %) over its
 * baseline *and* by more than an absolute floor (so a 0.3 ms → 0.4 ms
 * wobble on a trivial map is not a "33 % regression"). `--update` re-records.
 *
 * Pure functions, no I/O: tests/test_perf_budget.js exercises them directly.
 */

export const BUDGET_VERSION = 1;
export const DEFAULT_TOLERANCE = 0.15;

/** Metrics the ratchet watches: key in a budget entry → how to read it off a perf report, and its noise floor. */
export const METRICS = [
    { key: 'p95CpuMs', label: 'p95 CPU ms', read: (r) => r.cpuMs?.p95, floor: 0.5, digits: 2 },
    // Median, not p95: a lagging renderer flushes two frames at once now and then (64-82 draws against a steady ~30),
    // so a draw-call p95 depends on how many spikes a run happened to catch. The median is the scene's real cost.
    { key: 'drawCalls', label: 'median draw calls', read: (r) => r.drawCalls?.p50, floor: 4, digits: 0 },
];

/** @returns {{ version: number, tolerance: number, environment: string | null, maps: Record<string, Record<string, Record<string, number>>> }} */
export function emptyBudget() {
    return { version: BUDGET_VERSION, tolerance: DEFAULT_TOLERANCE, environment: null, maps: {} };
}

/** The ratcheted numbers of one perf report. */
export function metricsOf(report) {
    const out = {};
    for (const m of METRICS) {
        const v = m.read(report);
        if (typeof v === 'number' && Number.isFinite(v)) out[m.key] = Number(v.toFixed(m.digits + 1));
    }
    return out;
}

/**
 * @param {{ runs: object[], renderer?: string }} results `bench/results.json`
 * @param {ReturnType<typeof emptyBudget>} budget
 * @returns {{ rows: object[], failed: object[], missing: object[], envMismatch: string | null }}
 */
export function compareToBudget(results, budget) {
    const tolerance = budget.tolerance ?? DEFAULT_TOLERANCE;
    const rows = [];
    const failed = [];
    const missing = [];
    const envMismatch = budget.environment && results.renderer && budget.environment !== results.renderer
        ? `budget was recorded on "${budget.environment}", this run used "${results.renderer}"` : null;
    for (const report of results.runs) {
        const base = budget.maps?.[report.levelId]?.[report.tier];
        const cur = metricsOf(report);
        const row = { mapId: report.levelId, tier: report.tier, metrics: {}, status: base ? 'ok' : 'new' };
        for (const m of METRICS) {
            const now = cur[m.key];
            const was = base?.[m.key];
            if (now === undefined) continue;
            const delta = was === undefined ? null : now - was;
            const pct = was ? delta / was : null;
            const over = was !== undefined && pct !== null && pct > tolerance && delta > m.floor;
            row.metrics[m.key] = { now, was: was ?? null, pct, over };
            if (over) row.status = 'fail';
        }
        rows.push(row);
        if (row.status === 'fail') failed.push(row);
        if (row.status === 'new') missing.push(row);
    }
    return { rows, failed, missing, envMismatch };
}

/**
 * Re-record the baseline for every map/tier in `results` (others are kept, so a
 * partial run never wipes the rest of the file).
 */
export function updateBudget(budget, results) {
    const next = { ...emptyBudget(), ...budget, version: BUDGET_VERSION, maps: { ...(budget.maps ?? {}) } };
    if (results.renderer) next.environment = results.renderer;
    for (const report of results.runs) {
        next.maps[report.levelId] = { ...(next.maps[report.levelId] ?? {}), [report.tier]: metricsOf(report) };
    }
    next.maps = Object.fromEntries(Object.entries(next.maps).sort(([a], [b]) => a.localeCompare(b)));
    return next;
}

const fmtPct = (pct) => (pct === null ? '–' : `${pct >= 0 ? '+' : ''}${(pct * 100).toFixed(0)}%`);

/** Markdown table for the PR comment / job summary. */
export function renderMarkdown({ rows, failed, missing, envMismatch }, { tolerance = DEFAULT_TOLERANCE, renderer = '', failures = [] } = {}) {
    const lines = ['<!-- marbles-perf-table -->', '## Perf budget', ''];
    const verdict = failed.length || failures.length
        ? `**${failed.length} over budget**${failures.length ? `, ${failures.length} run(s) failed` : ''}`
        : 'all within budget';
    lines.push(`${verdict} (limit: +${(tolerance * 100).toFixed(0)}% over baseline, ${renderer || 'unknown renderer'}; ` +
        `${rows.length} map×tier runs, ${missing.length} without a baseline).`, '');
    if (envMismatch) lines.push(`> ⚠️ ${envMismatch}; numbers are not comparable.`, '');
    lines.push('| Map | Tier | p95 CPU ms | Δ | median draw calls | Δ | |', '|---|---|---:|---:|---:|---:|---|');
    const order = [...rows].sort((a, b) => (b.status === 'fail') - (a.status === 'fail') || a.mapId.localeCompare(b.mapId) || a.tier.localeCompare(b.tier));
    for (const r of order) {
        const cpu = r.metrics.p95CpuMs;
        const dc = r.metrics.drawCalls;
        const mark = r.status === 'fail' ? '❌' : r.status === 'new' ? '🆕' : '✅';
        lines.push(`| ${r.mapId} | ${r.tier} | ${cpu ? cpu.now.toFixed(2) : '–'} | ${cpu ? fmtPct(cpu.pct) : '–'}${cpu?.over ? ' ❗' : ''} | ` +
            `${dc ? dc.now.toFixed(0) : '–'} | ${dc ? fmtPct(dc.pct) : '–'}${dc?.over ? ' ❗' : ''} | ${mark} |`);
    }
    for (const f of failures) lines.push(`| ${f.mapId} | ${f.tier} | run failed: ${String(f.error).slice(0, 80)} | | | | ❌ |`);
    lines.push('', 'CPU time is JS time per frame (logic + physics + sync + Filament submit) along the level\'s recorded solution; ' +
        're-record with `npm run bench:levels -- --update` after an intended change.');
    return lines.join('\n');
}
