#!/usr/bin/env node
/**
 * Ghost / run verifier CLI — spawned by the FastAPI backend
 * (backend/storage/services/run_verify.py) for every ranked run and every
 * workshop publish.
 *
 *   echo '{"map": {...}, "marbleId": "classic_red", "inputs": "m3i1:..."}' \
 *     | node --experimental-strip-types --no-warnings server/ghost-verifier.mjs
 *
 * Reads ONE JSON request from stdin and writes ONE JSON response to stdout
 * (see server/verify-run.ts for both shapes). Exit code 0 whenever a
 * verdict was produced, including rejections; 1 on a malformed request or an
 * internal error (the backend then keeps the run `pending`).
 *
 *   --self-test   verify the bundled tutorial solution and exit 0/1.
 */
import process from 'node:process';

// stdout carries exactly one JSON document: route every console channel that
// zone builders, the WASM bridge or Rapier might use to stderr.
for (const method of ['log', 'info', 'warn', 'debug']) {
    console[method] = (...args) => process.stderr.write(`${args.map(String).join(' ')}\n`);
}

const { verifyRun } = await import('./verify-run.ts');

async function readStdin() {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8');
}

async function selfTest() {
    const fs = await import('node:fs');
    const { mapToRuntimeLevel } = await import('../src/levels/map-normalize.js');
    const { buildRunWorld } = await import('../src/game/ranked/run-world.ts');
    const { trackFromSolution, trimTrack, encodeInputTrackString } = await import('../src/game/ranked/input-track.ts');
    const { marblesInfo } = await import('../src/marbles_data.js');
    const map = JSON.parse(fs.readFileSync(new URL('../assets/maps/tutorial.json', import.meta.url), 'utf8'));
    const info = marblesInfo.find((m) => m.id === 'classic_red');
    const level = mapToRuntimeLevel(map, 'json');
    const { worldHash } = await buildRunWorld(level, info);
    const track = trackFromSolution(map.solution.inputs, info.id, worldHash);
    // The authored solution overshoots the finish; trim it to the step the
    // goal is reached so the track is what a live run would have recorded.
    const probe = await verifyRun({ map, marbleId: info.id, inputs: encodeInputTrackString(track) });
    if (!probe.finished) return { ok: false, finished: false, reason: `self-test: ${probe.reason}` };
    const inputs = encodeInputTrackString(trimTrack(track, probe.steps));
    return verifyRun({ map, marbleId: info.id, inputs, claimedSteps: probe.steps });
}

try {
    let response;
    if (process.argv.includes('--self-test')) {
        response = await selfTest();
    } else {
        const raw = await readStdin();
        let req;
        try {
            req = JSON.parse(raw);
        } catch {
            process.stderr.write('ghost-verifier: request is not JSON\n');
            process.exit(1);
        }
        if (!req || typeof req !== 'object') {
            process.stderr.write('ghost-verifier: request must be an object\n');
            process.exit(1);
        }
        response = await verifyRun(req);
    }
    process.stdout.write(`${JSON.stringify(response)}\n`);
    if (process.argv.includes('--self-test') && !response.ok) process.exitCode = 1;
} catch (err) {
    process.stderr.write(`ghost-verifier: ${err instanceof Error ? err.stack : String(err)}\n`);
    process.exit(1);
}
