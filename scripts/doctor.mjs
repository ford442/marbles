#!/usr/bin/env node
/**
 * Environment doctor: answers "why does my clean checkout fail with a confusing error?"
 *
 *   npm run doctor              all checks
 *   node scripts/doctor.mjs --deps   only the fast node_modules/lockfile check
 *                                    (run by the predev / pretypecheck hooks)
 *
 * Each check prints exactly one line (✔ ok, ✖ failed with the fix, – skipped).
 * Exit code is 1 when any check fails.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const depsOnly = process.argv.includes('--deps');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

/** @typedef {{ status: 'ok' | 'fail' | 'skip', message: string }} Result */

/** @param {string} message @returns {Result} */
const ok = (message) => ({ status: 'ok', message });
/** @param {string} message @returns {Result} */
const fail = (message) => ({ status: 'fail', message });
/** @param {string} message @returns {Result} */
const skip = (message) => ({ status: 'skip', message });

/**
 * @param {string} cmd
 * @param {string[]} args
 */
function run(cmd, args) {
    return spawnSync(cmd, args, {
        cwd: root,
        encoding: 'utf8',
        shell: process.platform === 'win32',
        maxBuffer: 64 * 1024 * 1024,
    });
}

/** Last non-empty line of a command's output, for a short failure reason. */
function lastLine(/** @type {string} */ text) {
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    return lines[lines.length - 1] ?? 'no output';
}

/** node_modules must match package-lock.json (the same tree `npm ci` produces). */
function checkDependencies() {
    const res = run(npm, ['ls', '--all', '--omit=optional']);
    if (res.error) return fail(`could not run npm (${res.error.message}); install Node.js with npm`);
    if (res.status === 0) return ok('dependencies: node_modules matches package-lock.json');

    const text = `${res.stdout}\n${res.stderr}`;
    /** @type {Set<string>} */
    const problems = new Set();
    for (const m of text.matchAll(/UNMET DEPENDENCY ([^\s]+?)(?:@[^@\s]*)?(?:\s|$)/g)) {
        if (m[1]) problems.add(`${m[1]} (missing)`);
    }
    for (const m of text.matchAll(/(?:missing|invalid|extraneous): ([^\s,]+?)@[^\s,]*/g)) {
        if (m[1]) problems.add(m[1]);
    }
    for (const m of text.matchAll(/(?:^|\s)(?:extraneous|invalid)\s+([^\s]+?)@/gm)) {
        if (m[1]) problems.add(m[1]);
    }
    // "x (missing)" and a bare "x" from another npm line are the same package.
    const names = [...problems].filter((n) => n.endsWith(' (missing)') || !problems.has(`${n} (missing)`));
    const shown = names.slice(0, 6).join(', ') + (names.length > 6 ? `, +${names.length - 6} more` : '');
    const detail = names.length ? shown : lastLine(text);
    return fail(`dependencies: node_modules is out of sync with package-lock.json: ${detail}. Run \`npm ci\``);
}

/** `--experimental-strip-types` runs the .ts tests and server scripts. */
function checkNode() {
    const supported = process.allowedNodeEnvironmentFlags.has('--experimental-strip-types');
    if (supported) return ok(`node: ${process.version} supports --experimental-strip-types`);
    return fail(`node: ${process.version} has no --experimental-strip-types. Install Node 22.6 or newer (CI uses 22)`);
}

/** wasm/build.sh owns the pin; read it so the two cannot drift. */
function emsdkPin() {
    try {
        const sh = readFileSync(path.join(root, 'wasm', 'build.sh'), 'utf8');
        return /^EMSCRIPTEN_VERSION_PIN="([^"]+)"/m.exec(sh)?.[1] ?? '3.1.50';
    } catch {
        return '3.1.50';
    }
}

/** When Emscripten is present it must be the pinned version, or `build:wasm` output differs from CI. */
function checkEmsdk() {
    const pin = emsdkPin();
    const candidates = [process.env.EMSDK, '/opt/emsdk', '/content/build_space/emsdk', '/root/emsdk']
        .filter((d) => typeof d === 'string' && existsSync(path.join(d, 'emsdk_env.sh')));
    const emcc = run('emcc', ['--version']);
    if (!emcc.error && emcc.status === 0) {
        const found = /(\d+\.\d+\.\d+)/.exec(emcc.stdout)?.[1];
        if (found === pin) return ok(`emsdk: emcc ${found} matches the pin`);
        return fail(`emsdk: active emcc is ${found ?? 'unknown'}, expected ${pin}. Run \`emsdk install ${pin} && emsdk activate ${pin}\` (wasm/build.sh does this itself)`);
    }
    if (candidates.length) {
        return ok(`emsdk: found at ${candidates[0]}; \`npm run build:wasm\` activates ${pin}`);
    }
    return skip(`emsdk: not installed (optional; the game falls back to JS physics, needs ${pin} only for \`npm run build:wasm\`)`);
}

/**
 * @param {string} label
 * @param {string} script npm script name
 * @param {string} fix
 */
function checkScript(label, script, fix) {
    const res = run(npm, ['run', '--silent', script]);
    if (res.status === 0) return ok(`${label}: \`npm run ${script}\` passes`);
    const reason = lastLine(`${res.stderr}\n${res.stdout}`);
    return fail(`${label}: \`npm run ${script}\` failed (${reason.replace(/^Run: .*$/, '').trim() || 'see output above'}). ${fix}`);
}

/** @type {Array<() => Result>} */
const checks = depsOnly
    ? [checkDependencies]
    : [
        checkDependencies,
        checkNode,
        checkEmsdk,
        () => checkScript('wasm', 'check:wasm', 'Rebuild with `npm run build:wasm` (needs emsdk) or restore with `git checkout public/wasm`'),
        () => checkScript('filament', 'check:materials', 'Run `npm run vendor:filament && npm run build:materials`'),
    ];

const icons = { ok: '✔', fail: '✖', skip: '–' };
let failed = 0;
for (const check of checks) {
    const r = check();
    if (r.status === 'fail') failed++;
    // Fast mode stays silent when everything is fine, so predev adds no noise.
    if (depsOnly && r.status === 'ok') continue;
    (r.status === 'fail' ? console.error : console.log)(`${icons[r.status]} ${r.message}`);
}
if (failed) {
    console.error(`doctor: ${failed} check${failed > 1 ? 's' : ''} failed`);
    process.exit(1);
}
if (!depsOnly) console.log('doctor: all checks passed');
