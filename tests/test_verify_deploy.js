/**
 * scripts/verify-deploy.mjs against local servers: isolated host passes,
 * a host without COOP/COEP or with a stale commit fails.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { verifyDeploy, isolationProblems } from '../scripts/verify-deploy.mjs';

console.log('test_verify_deploy.js');

function serve({ commit, isolated }) {
    const packs = JSON.stringify({ all: ['assets/physics-worker-AAAA.js', 'assets/rapier_wasm3d_bg-BBBB.wasm'] });
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://x');
        const headers = isolated ? { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' } : {};
        if (url.pathname.endsWith('/version.json')) { res.writeHead(200, { ...headers, 'Content-Type': 'application/json' }); res.end(JSON.stringify({ commit })); return; }
        if (url.pathname.endsWith('/packs.json')) { res.writeHead(200, { ...headers, 'Content-Type': 'application/json' }); res.end(packs); return; }
        res.writeHead(200, { ...headers, 'Cache-Control': 'no-cache' }); res.end('x');
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/marbles/` })));
}

assert.deepEqual(isolationProblems(new Headers({ 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp' })), []);
assert.equal(isolationProblems(new Headers()).length, 2);

const quiet = () => {};
const good = await serve({ commit: 'abc123', isolated: true });
const bare = await serve({ commit: 'abc123', isolated: false });
const stale = await serve({ commit: 'old999', isolated: true });
try {
    assert.equal((await verifyDeploy(good.url, 'abc123', { timeoutSec: 1, log: quiet })).ok, true);
    const noHeaders = await verifyDeploy(bare.url, 'abc123', { timeoutSec: 1, log: quiet });
    assert.equal(noHeaders.ok, false);
    assert.ok(noHeaders.failures.some((f) => /Cross-Origin-Embedder-Policy/.test(f)));
    const wrongCommit = await verifyDeploy(stale.url, 'abc123', { timeoutSec: 0, log: quiet });
    assert.equal(wrongCommit.ok, false);
    assert.ok(wrongCommit.failures.some((f) => /live commit is old999/.test(f)));
} finally {
    for (const s of [good, bare, stale]) s.server.close();
}
console.log('  ok');
