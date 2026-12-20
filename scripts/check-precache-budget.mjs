#!/usr/bin/env node
/**
 * Service-worker precache budget (CI), next to scripts/check-bundle-budget.mjs.
 *
 *   npx vite build && node scripts/check-precache-budget.mjs [distDir]
 *
 * Fails when the first-visit precache (the shell tier) grows past
 * scripts/precache-budget.json, contains a file that belongs to a level pack
 * or the editor, when a chapter pack or the shared game chunks outgrow their
 * limits, or when a level file is not covered by any pack.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.resolve(process.argv[2] ?? path.join(ROOT, 'dist'));
const budget = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'precache-budget.json'), 'utf8'));
const read = (name) => JSON.parse(fs.readFileSync(path.join(distDir, name), 'utf8'));

let failed = false;
const fail = (msg) => { failed = true; console.error(`✗ ${msg}`); };
const kb = (n) => (n / 1000).toFixed(1);

const report = read('precache-report.json');
const packs = read('packs.json');

console.log(`precache: ${report.count} files, ${kb(report.bytes)} KB (budget ${budget.shellMaxKB} KB), JS ${kb(report.jsBytes)} KB (budget ${budget.shellJsMaxKB} KB)`);
if (report.bytes / 1000 > budget.shellMaxKB) fail(`precache is ${kb(report.bytes)} KB, over the ${budget.shellMaxKB} KB budget`);
if (report.jsBytes / 1000 > budget.shellJsMaxKB) fail(`precached JS is ${kb(report.jsBytes)} KB, over the ${budget.shellJsMaxKB} KB budget`);
if (report.count > budget.shellMaxFiles) fail(`precache has ${report.count} files, over the ${budget.shellMaxFiles} file budget`);

for (const rule of budget.forbiddenInPrecache) {
    const re = new RegExp(rule.pattern);
    for (const file of report.files) {
        if (re.test(file.url)) fail(`${file.url} is precached — ${rule.reason}`);
    }
}

console.log(`common game chunks: ${kb(packs.common.bytes)} KB (budget ${budget.commonMaxKB} KB)`);
if (packs.common.bytes / 1000 > budget.commonMaxKB) fail(`shared game chunks are ${kb(packs.common.bytes)} KB, over ${budget.commonMaxKB} KB`);
for (const pack of packs.packs) {
    console.log(`pack ${pack.id}: ${kb(pack.bytes)} KB, ${pack.files.length} files (budget ${budget.packMaxKB} KB)`);
    if (pack.bytes / 1000 > budget.packMaxKB) fail(`pack "${pack.id}" is ${kb(pack.bytes)} KB, over ${budget.packMaxKB} KB`);
    for (const file of pack.files) {
        if (!fs.existsSync(path.join(distDir, file.url))) fail(`pack "${pack.id}" lists ${file.url}, which is not in the build`);
    }
}

// Every shipped campaign map must be reachable from some pack.
const packed = new Set(packs.packs.flatMap((p) => p.files.map((f) => f.url)));
const unpackedMaps = packs.all.filter((p) => /^assets\/maps\/[^/]+\.[0-9a-f]{8}\.json$/.test(p) && !packed.has(p) && !/TEMPLATE|_extreme\./.test(p));
if (unpackedMaps.length) fail(`maps not in any chapter pack: ${unpackedMaps.join(', ')}`);

if (!failed) console.log('✓ precache budget OK');
else process.exitCode = 1;
