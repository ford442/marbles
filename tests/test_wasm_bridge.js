/**
 * test_wasm_bridge.js
 *
 * Unit tests for the pure-JS fallback implementations in src/wasm-bridge.js.
 * These run without building the WASM binary and validate that every fallback
 * function returns numerically correct results.
 *
 * Run with:
 *   node tests/test_wasm_bridge.js
 */

import {
    _testExports,
    FORCE_BATCH_THRESHOLD,
    WASM_HEAP_BATCH_MIN,
    getPhysicsBackend,
} from '../src/wasm-bridge.js';

const {
    jsFallback,
    computeForceFieldScalar,
    shouldUseWasmHeapBatch,
} = _testExports;

// ── Minimal test harness ──────────────────────────────────────────────────────

let pass = 0, fail = 0;

function approxEq(a, b, tol = 1e-5) {
    if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < tol;
    if (typeof a === 'object' && typeof b === 'object') {
        return Object.keys(b).every(k => Math.abs(a[k] - b[k]) < tol);
    }
    return a === b;
}

function test(name, got, expected, tol = 1e-5) {
    if (approxEq(got, expected, tol)) {
        console.log(`  ✅  ${name}`);
        pass++;
    } else {
        console.error(`  ❌  ${name}`);
        console.error(`       got     :`, got);
        console.error(`       expected:`, expected);
        fail++;
    }
}

function runScalarBatchParity(name, scalarFn, batchFn, argsList, tol = 1e-5) {
    const count = argsList.length;
    const positions = new Float32Array(count * 3);
    const strengths = new Float32Array(count);
    const out = new Float32Array(count * 3);

    for (let i = 0; i < count; i++) {
        const args = argsList[i];
        const scalar = scalarFn(...args);
        const base = i * 3;
        positions[base] = args[3];
        positions[base + 1] = args[4];
        positions[base + 2] = args[5];
        strengths[i] = args[6];
        out[base] = scalar.x;
        out[base + 1] = scalar.y;
        out[base + 2] = scalar.z;
    }

    const batchOut = new Float32Array(count * 3);
    batchFn(positions, strengths, batchOut, count, ...argsList[0].slice(0, 3), ...argsList[0].slice(7));

    for (let i = 0; i < count * 3; i++) {
        if (Math.abs(out[i] - batchOut[i]) > tol) {
            test(`${name} parity [${i}]`, batchOut[i], out[i], tol);
            return;
        }
    }
    test(`${name} batch matches scalar`, true, true);
}

// ── Tests ─────────────────────────────────────────────────────────────────────

console.log('MarblePhysics JS fallback tests\n');
test('FORCE_BATCH_THRESHOLD is positive', FORCE_BATCH_THRESHOLD > 0, true);
test('WASM_HEAP_BATCH_MIN exceeds FORCE_BATCH_THRESHOLD', WASM_HEAP_BATCH_MIN > FORCE_BATCH_THRESHOLD, true);
test('shouldUseWasmHeapBatch false below crossover', shouldUseWasmHeapBatch(WASM_HEAP_BATCH_MIN - 1), false);
test('shouldUseWasmHeapBatch true at crossover', shouldUseWasmHeapBatch(WASM_HEAP_BATCH_MIN), true);
test('getPhysicsBackend defaults to pending before init', getPhysicsBackend(), 'pending');

// computeDopplerRate
console.log('\ncomputeDopplerRate');
// Marble at origin moving toward the camera at (10,0,0): rate > 1 (pitch up).
test(
    'approaching source raises rate',
    jsFallback.computeDopplerRate(5, 0, 0, 10, 0, 0, 0, 0, 0, 20, 0.3) > 1,
    true
);
// Marble moving away from the camera: rate < 1 (pitch down).
test(
    'receding source lowers rate',
    jsFallback.computeDopplerRate(-5, 0, 0, 10, 0, 0, 0, 0, 0, 20, 0.3) < 1,
    true
);
// Stationary source: no shift.
test('stationary source = 1', jsFallback.computeDopplerRate(0, 0, 0, 10, 0, 0, 0, 0, 0, 20, 0.3), 1);
// Velocity purely perpendicular to the listener axis: no radial component.
test(
    'perpendicular motion = 1',
    jsFallback.computeDopplerRate(0, 5, 0, 10, 0, 0, 0, 0, 0, 20, 0.3),
    1
);
// Extreme approach speed clamps to 1 + maxShift.
test(
    'clamps to +maxShift',
    jsFallback.computeDopplerRate(1000, 0, 0, 10, 0, 0, 0, 0, 0, 20, 0.3),
    1.3
);
// Extreme recede speed clamps to 1 - maxShift.
test(
    'clamps to -maxShift',
    jsFallback.computeDopplerRate(-1000, 0, 0, 10, 0, 0, 0, 0, 0, 20, 0.3),
    0.7
);
// Degenerate zero-distance case falls back to 1 rather than dividing by zero.
test('zero distance = 1', jsFallback.computeDopplerRate(5, 0, 0, 0, 0, 0, 0, 0, 0, 20, 0.3), 1);

// computeForceField
console.log('\ncomputeForceField');
const ff = jsFallback.computeForceField(0, 0, 0, 5, 0, 0, 20, 1.0, 0.5, 25);
test('force points toward field origin', ff, { x: -4, y: 0, z: 0 });
const ffFar = jsFallback.computeForceField(0, 0, 0, 30, 0, 0, 20, 1.0, 0.5, 25);
test('zero force beyond maxDist', ffFar, { x: 0, y: 0, z: 0 });
const ff2 = jsFallback.computeForceField(0, 0, 0, 2, 0, 0, 4, 2.0, 0.5, 25);
test('inverse-square at dist=2', ff2.x, -1, 1e-4);

console.log('\ncomputeForceFieldInto');
const intoOut = new Float32Array(3);
jsFallback.computeForceFieldInto(intoOut, 0, 0, 0, 5, 0, 0, 20, 1.0, 0.5, 25, 0);
test('Into matches scalar object', intoOut[0], ff.x, 1e-4);
test('Into y/z', intoOut[1], ff.y, 1e-4);

// softening (magnet-style)
console.log('\ncomputeForceField softening');
const magnet = jsFallback.computeForceField(0, 0, 0, 2, 0, 0, 150, 2.0, 0.5, 20, 1.0);
test('soft inverse-square at dist=2', magnet.x, -150 / 5, 1e-4);

// computeSpringForce
console.log('\ncomputeSpringForce');
const sf = jsFallback.computeSpringForce(0, 0, 0, 10, 0, 0, 5, 1, 0, 0, 0, 0);
test('spring extension 5 → force 5', sf, { x: 5, y: 0, z: 0 });
const sfComp = jsFallback.computeSpringForce(8, 0, 0, 10, 0, 0, 5, 1, 0, 0, 0, 0);
test('compressed spring pushes away', sfComp.x, -3, 1e-4);
const sfDamp = jsFallback.computeSpringForce(0, 0, 0, 10, 0, 0, 5, 1, 2, 2, 0, 0);
test('damping subtracts from spring force', sfDamp.x, 5 - 2 * 2, 1e-4);

console.log('\ncomputeSpringForceInto');
const springInto = new Float32Array(3);
jsFallback.computeSpringForceInto(springInto, 0, 0, 0, 10, 0, 0, 5, 1, 0, 0, 0, 0);
test('Spring Into matches scalar', springInto[0], sf.x, 1e-4);

// closestPointOnSegment
console.log('\nclosestPointOnSegment');
const cp1 = jsFallback.closestPointOnSegment(0, 0, 0, 10, 0, 0, 4, 3, 0);
test('closest point on horizontal segment', cp1, { x: 4, y: 0, z: 0 });
const cp2 = jsFallback.closestPointOnSegment(0, 0, 0, 10, 0, 0, -5, 0, 0);
test('clamp to segment start', cp2, { x: 0, y: 0, z: 0 });
const cp3 = jsFallback.closestPointOnSegment(0, 0, 0, 10, 0, 0, 15, 0, 0);
test('clamp to segment end', cp3, { x: 10, y: 0, z: 0 });
const cp4 = jsFallback.closestPointOnSegment(5, 5, 5, 5, 5, 5, 0, 0, 0);
test('degenerate segment returns p0', cp4, { x: 5, y: 5, z: 5 });

// batch parity (field parameters must be uniform across the batch)
console.log('\ncomputeForceFieldsBatch parity');
runScalarBatchParity(
    'black-hole style',
    computeForceFieldScalar,
    (positions, strengths, out, count, fx, fy, fz, falloff, minDist, maxDist, softening) =>
        jsFallback.computeForceFieldsBatch(
            positions, strengths, out, count, fx, fy, fz, falloff, minDist, maxDist, softening
        ),
    [
        [0, 0, 0, 5, 0, 0, 20, 1.0, 0.5, 25, 0],
        [0, 0, 0, 30, 0, 0, 20, 1.0, 0.5, 25, 0],
        [0, 0, 0, 8, 0, 0, 20, 1.0, 0.5, 25, 0],
    ]
);

const invSqScalar = computeForceFieldScalar(0, 0, 0, 2, 0, 0, 4, 2.0, 0.5, 25, 0);
const invSqPositions = new Float32Array([2, 0, 0]);
const invSqStrengths = new Float32Array([4]);
const invSqOut = new Float32Array(3);
jsFallback.computeForceFieldsBatch(
    invSqPositions, invSqStrengths, invSqOut, 1,
    0, 0, 0, 2.0, 0.5, 25, 0
);
test('inverse-square batch matches scalar', invSqOut[0], invSqScalar.x, 1e-4);

runScalarBatchParity(
    'magnet style',
    computeForceFieldScalar,
    (positions, strengths, out, count, fx, fy, fz, falloff, minDist, maxDist, softening) =>
        jsFallback.computeForceFieldsBatch(
            positions, strengths, out, count, fx, fy, fz, falloff, minDist, maxDist, softening
        ),
    [
        [0, 0, 0, 2, 0, 0, 150, 2.0, 0.5, 20, 1.0],
        [0, 0, 0, 10, 0, 0, 150, 2.0, 0.5, 20, 1.0],
    ]
);

// ── Summary ───────────────────────────────────────────────────────────────────

console.log(`\n${pass + fail} tests: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
