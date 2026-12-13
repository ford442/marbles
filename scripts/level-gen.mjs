#!/usr/bin/env node
/**
 * Seeded course generator CLI (src/levels/procgen/).
 *
 *   npm run level:gen -- --seed 42 --difficulty 3            # writes generated/gen_d3_s42.json
 *   npm run level:gen -- --seed 42 --difficulty 3 --out my.json
 *   npm run level:gen -- --seed 7 --difficulty 5 --reseed     # step to derived seeds while a seed is rejected
 *   npm run level:gen -- --seed 42 --difficulty 3 --stdout    # print the map instead of writing a file
 *   add --no-probes to skip the careful/bold driving styles (faster, no par-variance check)
 *
 * The map is plain Level Format v2 with a recorded `solution`, so
 * `npm run level:lab -- <file>` passes it and the game, editor, workshop and
 * ranked verifier treat it like any hand-made map. Exit status 1: rejected.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { generateAccepted, generateCourse } from '../src/levels/procgen/validate.ts';
import { serializeMap } from '../src/levels/procgen/format.ts';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name, fallback) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] !== undefined && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};

const seedArg = value('--seed', '1');
const seed = Number(seedArg);
const difficulty = Number(value('--difficulty', '3'));
if (!Number.isSafeInteger(seed) || seed < 0) {
    console.error(`--seed must be a non-negative integer (got "${seedArg}")`);
    process.exit(2);
}
if (!(difficulty >= 1 && difficulty <= 5)) {
    console.error('--difficulty must be 1 (easy) … 5 (extreme)');
    process.exit(2);
}

const options = { probes: !flag('--no-probes') };
const result = flag('--reseed')
    ? await generateAccepted(seed, difficulty, { ...options, attempts: Number(value('--reseed', '8')) || 8 })
    : await generateCourse(seed, difficulty, options);

const kinds = result.course.segments.map((s) => `${s.kind}/${s.tier}`).join(' ');
const status = result.ok ? '✓' : '✗';
console.error(`${status} seed ${result.seed}, difficulty ${result.difficulty}: ${kinds}`);
console.error(`  repairs ${result.repairs}, par ${result.timeSec.toFixed(2)} s, par spread ${(result.parSpread * 100).toFixed(0)}%`);
if (!result.ok) {
    for (const reason of result.reasons) console.error(`  - ${reason}`);
    process.exit(1);
}

const text = serializeMap(result.map);
if (flag('--stdout')) {
    process.stdout.write(text);
} else {
    const out = value('--out', path.join('generated', `${result.map.id}.json`));
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, text);
    console.error(`  wrote ${out}`);
    console.error(`  check: npm run level:lab -- ${out}`);
}
