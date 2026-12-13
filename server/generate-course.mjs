#!/usr/bin/env node
/**
 * Course generator CLI for the backend's daily course
 * (backend/storage/services/daily.py). Same stdin/stdout protocol as the ghost
 * verifier: ONE JSON request on stdin, ONE JSON response on stdout, exit 0
 * whenever a verdict was produced, 1 on a malformed request or internal error.
 *
 *   echo '{"seed": 42, "difficulty": 3, "id": "daily_20261213", "name": "Daily 2026-12-13"}' \
 *     | node --experimental-strip-types --no-warnings server/generate-course.mjs
 *
 * Request:  { seed, difficulty (1-5), attempts?: 8, id?, name?, marbleId?: "classic_red" }
 * Response: { ok, seed, difficulty, tried: number[], reasons: string[],
 *             map?, mapJson?, track?, steps?, timeSec? }
 *
 * `seed` moves to derived seeds while one is rejected: unsolvable, too much par
 * variance, or a solution that does not finish under ranked rules (the same
 * check the editor runs before publishing). `track` is that solution as an
 * `m3i1:` ranked input track, so the backend can verify the map once and store
 * it exactly like a workshop publish.
 *
 *   --self-test   generate seed 42 / difficulty 3 and exit 0/1.
 */
import process from 'node:process';

// stdout carries exactly one JSON document.
for (const method of ['log', 'info', 'warn', 'debug']) {
    console[method] = (...args) => process.stderr.write(`${args.map(String).join(' ')}\n`);
}

const { generateCourse } = await import('../src/levels/procgen/validate.ts');
const { deriveSeed } = await import('../src/levels/procgen/rng.ts');
const { serializeMap } = await import('../src/levels/procgen/format.ts');
const { mapToRuntimeLevel } = await import('../src/levels/map-normalize.js');
const { buildRunWorld } = await import('../src/game/ranked/run-world.ts');
const { RunSim } = await import('../src/game/ranked/run-sim.ts');
const { encodeInputTrackString, trackFromSolution, trackSteps, trimTrack } = await import('../src/game/ranked/input-track.ts');
const { marblesInfo } = await import('../src/marbles_data.js');

/** The recorded solution replayed under ranked rules → an `m3i1:` track, or why not. */
async function rankedTrack(map, marbleId) {
    const info = marblesInfo.find((m) => m.id === marbleId);
    if (!info) throw new Error(`unknown marble "${marbleId}"`);
    const level = mapToRuntimeLevel(map, 'json');
    const world = await buildRunWorld(level, info);
    const sim = new RunSim(world.host, world.marble, level);
    const track = trackFromSolution(map.solution.inputs, info.id, world.worldHash, world.kernels.backend);
    for (const input of trackSteps(track)) {
        sim.step(input);
        if (sim.done) break;
    }
    if (!sim.finished) return { reason: 'the recorded solution does not finish under ranked rules' };
    return { track: encodeInputTrackString(trimTrack(track, sim.steps)), steps: sim.steps, timeSec: sim.timeSec };
}

async function generate(req) {
    const difficulty = Number(req.difficulty);
    const seed = Number(req.seed);
    const attempts = Math.min(Math.max(Number(req.attempts) || 8, 1), 32);
    const marbleId = typeof req.marbleId === 'string' ? req.marbleId : 'classic_red';
    if (!Number.isSafeInteger(seed) || seed < 0 || !(difficulty >= 1 && difficulty <= 5)) {
        return { ok: false, seed, difficulty, tried: [], reasons: ['seed must be a non-negative integer and difficulty 1-5'] };
    }
    const tried = [];
    const reasons = [];
    for (let k = 0; k < attempts; k++) {
        const s = k === 0 ? seed : deriveSeed(seed, `retry${k}`);
        tried.push(s);
        const result = await generateCourse(s, difficulty);
        if (!result.ok) { reasons.push(`seed ${s}: ${result.reasons[0] ?? 'rejected'}`); continue; }
        const map = { ...result.map };
        if (typeof req.id === 'string') map.id = req.id;
        if (typeof req.name === 'string') map.name = req.name;
        const ranked = await rankedTrack(map, marbleId);
        if (!ranked.track) { reasons.push(`seed ${s}: ${ranked.reason}`); continue; }
        return {
            ok: true, seed: s, difficulty: result.difficulty, tried, reasons, map, mapJson: serializeMap(map),
            track: ranked.track, steps: ranked.steps, timeSec: ranked.timeSec,
        };
    }
    return { ok: false, seed, difficulty, tried, reasons };
}

async function readStdin() {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8');
}

try {
    let response;
    if (process.argv.includes('--self-test')) {
        response = await generate({ seed: 42, difficulty: 3 });
        response.map = undefined;
        response.mapJson = undefined;
        if (!response.ok) process.exitCode = 1;
    } else {
        let req;
        try {
            req = JSON.parse(await readStdin());
        } catch {
            process.stderr.write('generate-course: request is not JSON\n');
            process.exit(1);
        }
        if (!req || typeof req !== 'object') {
            process.stderr.write('generate-course: request must be an object\n');
            process.exit(1);
        }
        response = await generate(req);
    }
    process.stdout.write(`${JSON.stringify(response)}\n`);
} catch (err) {
    process.stderr.write(`generate-course: ${err instanceof Error ? err.stack : String(err)}\n`);
    process.exit(1);
}
