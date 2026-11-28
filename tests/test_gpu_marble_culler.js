import assert from 'node:assert/strict';
import {
    GpuMarbleCuller,
    HIDE_STREAK,
    packMarblePositions,
    parseGpuCullParam,
} from '../src/rendering/gpu-marble-culler.js';
import { releaseDevice, _testExports } from '../src/gpu-chores/index.js';

function marble(id, x, y = 0, z = 0) {
    const pos = { x, y, z };
    return { id, entity: `e${id}`, rigidBody: { translation: () => pos }, pos };
}

function fakeGame(marbles) {
    const inScene = new Set(marbles.map((m) => m.entity));
    return {
        rendererType: 'filament',
        marbles,
        playerMarble: marbles[0],
        _cameraState: { eye: [0, 0, 0], target: [0, 0, -1] },
        scene: {
            addEntity: (e) => inScene.add(e),
            remove: (e) => inScene.delete(e),
        },
        inScene,
    };
}

/** Drive one full pass (update + await the in-flight jobs). */
async function pass(culler, now) {
    culler.update(now);
    await culler._inflight;
}

function testParam() {
    assert.deepEqual(parseGpuCullParam(''), { mode: 'auto', forced: false });
    assert.deepEqual(parseGpuCullParam('?gpuCull=0'), { mode: 'off', forced: false });
    assert.deepEqual(parseGpuCullParam('?gpuCull=gpu'), { mode: 'gpu', forced: true });
    assert.deepEqual(parseGpuCullParam('?gpuCull=cpu'), { mode: 'cpu', forced: true });
    assert.deepEqual(parseGpuCullParam('?gpuCull=1'), { mode: 'auto', forced: true });
}

function testPack() {
    const out = new Float32Array(9);
    const packed = packMarblePositions([marble(1, 1, 2, 3), marble(2, 4, 5, 6)], out);
    assert.deepEqual(Array.from(packed), [1, 2, 3, 4, 5, 6]);
}

async function testHidesAfterStreakShowsImmediately() {
    releaseDevice();
    const marbles = [marble(0, 0), marble(1, 10), marble(2, 500), marble(3, 1000)];
    const game = fakeGame(marbles);
    const culler = new GpuMarbleCuller(game, { search: '?gpuCull=cpu', hideDist: 230, intervalMs: 0 });

    for (let i = 0; i < HIDE_STREAK - 1; i++) await pass(culler, i);
    assert.equal(culler.stats.hidden, 0, 'one late result must not pop a marble out');
    await pass(culler, 10);
    assert.equal(culler.stats.backend, 'cpu');
    assert.equal(culler.stats.candidates, 3, 'player is not a candidate');
    assert.equal(culler.stats.visible, 1);
    assert.equal(culler.stats.hidden, 2);
    assert.equal(marbles[2]._gpuCulled, true);
    assert.equal(marbles[3]._gpuCulled, true);
    assert.ok(!game.inScene.has('e2') && !game.inScene.has('e3'));
    assert.ok(game.inScene.has('e0') && game.inScene.has('e1'));

    // Coming back in range shows on the very next result.
    marbles[2].pos.x = 50;
    await pass(culler, 20);
    assert.equal(marbles[2]._gpuCulled, false);
    assert.ok(game.inScene.has('e2'));
    assert.equal(culler.stats.hidden, 1);
}

async function testPlayerNeverCulled() {
    const marbles = [marble(0, 0), marble(1, 900)];
    const game = fakeGame(marbles);
    const culler = new GpuMarbleCuller(game, { search: '?gpuCull=cpu', intervalMs: 0 });
    for (let i = 0; i < HIDE_STREAK; i++) await pass(culler, i);
    assert.equal(marbles[1]._gpuCulled, true);
    // Switching to a culled marble brings it back before anything else runs.
    game.playerMarble = marbles[1];
    culler.update(100);
    assert.equal(marbles[1]._gpuCulled, false);
    assert.ok(game.inScene.has('e1'));
}

async function testAutoThresholdAndOff() {
    const few = [marble(0, 0), marble(1, 900)];
    const auto = new GpuMarbleCuller(fakeGame(few), { search: '', intervalMs: 0 });
    for (let i = 0; i < HIDE_STREAK; i++) await pass(auto, i);
    assert.equal(auto.stats.active, false, 'below GPU_CULL_MIN_MARBLES the per-entity path is used');
    assert.equal(few[1]._gpuCulled, undefined);

    const off = new GpuMarbleCuller(fakeGame([marble(0, 0), marble(1, 900)]), { search: '?gpuCull=0', intervalMs: 0 });
    off.update(0);
    assert.equal(off._inflight, null);

    const simple = fakeGame([marble(0, 0), marble(1, 900)]);
    simple.rendererType = 'simple-webgl';
    const c = new GpuMarbleCuller(simple, { search: '?gpuCull=1', intervalMs: 0 });
    c.update(0);
    assert.equal(c._inflight, null);
}

async function testRestoresWhenDeactivated() {
    const marbles = [marble(0, 0), marble(1, 900)];
    const game = fakeGame(marbles);
    const culler = new GpuMarbleCuller(game, { search: '?gpuCull=cpu', intervalMs: 0 });
    for (let i = 0; i < HIDE_STREAK; i++) await pass(culler, i);
    assert.equal(marbles[1]._gpuCulled, true);
    culler.mode = 'off';
    culler.update(50);
    assert.equal(marbles[1]._gpuCulled, false);
    assert.ok(game.inScene.has('e1'));
}

async function testLevelReloadDiscardsStaleResult() {
    const marbles = [marble(0, 0), marble(1, 900)];
    const game = fakeGame(marbles);
    const culler = new GpuMarbleCuller(game, { search: '?gpuCull=cpu', intervalMs: 0 });
    for (let i = 0; i < HIDE_STREAK - 1; i++) await pass(culler, i);
    culler.update(10);
    // Level unloads while the pass is in flight: the old marbles are destroyed.
    const next = [marble(10, 0), marble(11, 5)];
    game.marbles = next;
    game.playerMarble = next[0];
    culler.reset();
    await culler._inflight;
    assert.equal(marbles[1]._gpuCulled, undefined, 'a destroyed marble must not be touched');
    assert.equal(culler.stats.hidden, 0);
}

async function testGpuFailureDropsToCpu() {
    releaseDevice();
    const { adoptDevice } = await import('../src/gpu-chores/index.js');
    adoptDevice({ lost: new Promise(() => {}) });
    _testExports.setGpuBackendForTest({
        async batchedDistance() { return { distances: null, gpuBuffer: { resident: true } }; },
        async compactF32() { throw new Error('mapAsync failed'); },
        dispose() {},
    });
    const origWarn = console.warn;
    console.warn = () => {};
    try {
        const marbles = [marble(0, 0), marble(1, 900)];
        const culler = new GpuMarbleCuller(fakeGame(marbles), { search: '?gpuCull=1', intervalMs: 0 });
        await pass(culler, 0);
        assert.equal(culler.stats.failures, 1);
        assert.equal(culler.mode, 'cpu');
        await pass(culler, 1);
        assert.equal(culler.stats.backend, 'cpu');
        assert.equal(culler.stats.failures, 1);
    } finally {
        console.warn = origWarn;
        releaseDevice();
    }
}

testParam();
testPack();
await testHidesAfterStreakShowsImmediately();
await testPlayerNeverCulled();
await testAutoThresholdAndOff();
await testRestoresWhenDeactivated();
await testLevelReloadDiscardsStaleResult();
await testGpuFailureDropsToCpu();
console.log('GPU marble culler tests passed');
