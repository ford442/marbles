#!/usr/bin/env node
/**
 * Post-deploy check (run by .github/workflows/deploy.yml, usable by hand):
 *
 *   node scripts/verify-deploy.mjs <site-url> [expected-commit] [--timeout=120]
 *
 * 1. waits until <site>/version.json reports the expected commit (uploads can
 *    take a moment to become visible),
 * 2. verifies cross-origin isolation headers (COOP same-origin + COEP
 *    require-corp) on the HTML, the service worker, a worker script and the
 *    wasm: the physics worker needs SharedArrayBuffer, which only an isolated
 *    page gets, and a worker script served without COEP is blocked,
 * 3. checks the service-worker and entry documents are not long-cached and
 *    that hashed assets are immutable (warnings: they do not fail the run).
 */
const args = process.argv.slice(2);
const flags = Object.fromEntries(args.filter((a) => a.startsWith('--')).map((a) => a.slice(2).split('=')));
const [siteArg, expectedCommit] = args.filter((a) => !a.startsWith('--'));

/** @param {Headers} headers @returns {string[]} problems */
export function isolationProblems(headers) {
    const problems = [];
    if ((headers.get('cross-origin-opener-policy') ?? '').toLowerCase() !== 'same-origin') problems.push('Cross-Origin-Opener-Policy is not "same-origin"');
    const coep = (headers.get('cross-origin-embedder-policy') ?? '').toLowerCase();
    if (coep !== 'require-corp' && coep !== 'credentialless') problems.push('Cross-Origin-Embedder-Policy is not "require-corp"');
    return problems;
}

/** @param {string} cacheControl @returns {number | null} max-age seconds */
function maxAge(cacheControl) {
    const m = /max-age=(\d+)/.exec(cacheControl);
    return m ? Number(m[1]) : null;
}

export async function verifyDeploy(site, expected, { timeoutSec = 120, fetchImpl = fetch, log = console.log } = {}) {
    const base = site.endsWith('/') ? site : `${site}/`;
    const get = (rel, init) => fetchImpl(new URL(rel, base), { redirect: 'follow', ...init });
    const failures = [];
    const warnings = [];

    // 1. The deployed commit.
    const deadline = Date.now() + timeoutSec * 1000;
    let live = null;
    for (;;) {
        try {
            const res = await get(`version.json?t=${Date.now()}`, { cache: 'no-store' });
            if (res.ok) live = await res.json();
        } catch (err) {
            log(`version.json: ${err.message}`);
        }
        if (live && (!expected || live.commit === expected)) break;
        if (Date.now() > deadline) break;
        log(`waiting for ${expected ? expected.slice(0, 7) : 'version.json'}${live ? ` (live: ${String(live.commit).slice(0, 7)})` : ''}…`);
        await new Promise((r) => setTimeout(r, 5000));
    }
    if (!live) failures.push('version.json is missing or unreadable');
    else if (expected && live.commit !== expected) failures.push(`live commit is ${live.commit}, expected ${expected}`);
    else log(`live commit: ${live.commit}`);

    // 2. Isolation headers on everything that matters for SharedArrayBuffer.
    let packs = null;
    try {
        const res = await get('packs.json', { cache: 'no-store' });
        packs = res.ok ? await res.json() : null;
    } catch { /* reported below */ }
    if (!packs) failures.push('packs.json is missing or unreadable');
    const pick = (re) => packs?.all.find((p) => re.test(p));
    const targets = [
        ['', 'index.html'],
        ['sw.js', 'service worker'],
        ['filament.wasm', 'filament.wasm'],
        [pick(/^assets\/physics-worker-[^/]+\.js$/), 'physics worker script'],
        [pick(/^assets\/rapier_wasm3d_bg-[^/]+\.wasm$/), 'Rapier wasm'],
    ];
    const checked = {};
    for (const [rel, label] of targets) {
        if (rel === undefined) { failures.push(`${label}: not listed in packs.json`); continue; }
        try {
            const res = await get(rel);
            checked[label] = res;
            if (!res.ok) { failures.push(`${label}: HTTP ${res.status}`); continue; }
            for (const problem of isolationProblems(res.headers)) failures.push(`${label}: ${problem}`);
        } catch (err) {
            failures.push(`${label}: ${err.message}`);
        }
    }

    // 3. Caching hygiene.
    for (const label of ['index.html', 'service worker']) {
        const cc = checked[label]?.headers.get('cache-control') ?? '';
        const age = maxAge(cc);
        if (age !== null && age > 300) warnings.push(`${label} is cached for ${age}s (${cc}); updates will be slow to appear`);
    }
    const hashed = checked['physics worker script'];
    if (hashed && !/immutable|max-age=(\d{7,})/.test(hashed.headers.get('cache-control') ?? '')) {
        warnings.push('hashed assets are not served with a long-lived/immutable Cache-Control');
    }

    for (const w of warnings) log(`warning: ${w}`);
    for (const f of failures) log(`✗ ${f}`);
    if (failures.length === 0) log('✓ deploy verified');
    return { ok: failures.length === 0, failures, warnings, live };
}

if (import.meta.url === `file://${process.argv[1]}`) {
    if (!siteArg) {
        console.error('usage: node scripts/verify-deploy.mjs <site-url> [expected-commit] [--timeout=120]');
        process.exit(2);
    }
    const result = await verifyDeploy(siteArg, expectedCommit, { timeoutSec: Number(flags.timeout ?? 120) });
    process.exit(result.ok ? 0 : 1);
}
