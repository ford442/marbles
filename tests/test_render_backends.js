import assert from 'node:assert/strict';
import {
    FilamentWebGL2Backend,
    FilamentWebGPUBackend,
    createRenderBackendEngine,
    requestedRenderBackend,
} from '../src/rendering/render-backends.ts';
import { buildContextProfile } from '../src/rendering/context-profile.js';

const profile = buildContextProfile({ quality: 'high', platform: { isMobile: false, prefersLowPower: false, isSafari: false } });
const device = { label: 'probe-device' };

/** Fake Filament: records `Engine.create` calls; optionally a WebGPU-capable build. */
function fakeFilament({ webgpu = false, throwOnWebGPU = false, boundBackend } = {}) {
    const calls = [];
    const Filament = {
        Engine: {
            create(canvas, options) {
                calls.push({ canvas, options });
                if (options.backend !== undefined && throwOnWebGPU) throw new Error('no adapter for canvas');
                return {
                    options,
                    getBackend: boundBackend === undefined ? undefined : () => boundBackend,
                };
            },
        },
    };
    if (webgpu) Filament['Engine$Backend'] = { OPENGL: 1, WEBGPU: 4 };
    return { Filament, calls };
}

function testRequestParsing() {
    assert.equal(requestedRenderBackend(''), 'filament-webgl2');
    assert.equal(requestedRenderBackend('?renderer=filament'), 'filament-webgl2');
    assert.equal(requestedRenderBackend('?renderer=webgpu'), 'filament-webgpu');
    assert.equal(requestedRenderBackend('?renderer=WebGPU&level=1'), 'filament-webgpu');
}

function testWebGL2Default() {
    const { Filament, calls } = fakeFilament();
    const canvas = { id: 'c' };
    const created = createRenderBackendEngine({
        Filament, canvas, profile, requested: 'filament-webgl2', webgpu: { getDevice: () => device },
    });
    assert.equal(created.backend.kind, 'filament-webgl2');
    assert.equal(created.info.api, 'webgl2');
    assert.equal(created.info.fallbackReason, '');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].options, profile.webgl);
    assert.equal(created.canvas, canvas);
}

function testWebGPURequestOnTodaysBuildFallsBack() {
    // The vendored Filament web build has no Engine$Backend.WEBGPU.
    const { Filament, calls } = fakeFilament();
    const created = createRenderBackendEngine({
        Filament, canvas: {}, profile, requested: 'filament-webgpu',
        webgpu: { getDevice: () => device, hasNavigatorGpu: () => true },
        adapter: { vendor: 'acme', architecture: 'x', device: '', description: '' },
    });
    assert.equal(created.info.requested, 'filament-webgpu');
    assert.equal(created.info.active, 'filament-webgl2');
    assert.equal(created.info.api, 'webgl2');
    assert.match(created.info.fallbackReason, /no WebGPU backend/);
    assert.equal(created.info.adapter.vendor, 'acme');
    assert.equal(calls.length, 1, 'no WebGPU attempt when unsupported');
    assert.equal(calls[0].options.backend, undefined);
}

function testUnsupportedReasons() {
    const webgpuBuild = fakeFilament({ webgpu: true }).Filament;
    assert.match(new FilamentWebGPUBackend({ getDevice: () => device, hasNavigatorGpu: () => false }).unsupportedReason(webgpuBuild), /navigator\.gpu/);
    assert.match(new FilamentWebGPUBackend({ getDevice: () => null, hasNavigatorGpu: () => true }).unsupportedReason(webgpuBuild), /boot probe/);
    assert.equal(new FilamentWebGPUBackend({ getDevice: () => device, hasNavigatorGpu: () => true }).unsupportedReason(webgpuBuild), '');
    assert.equal(new FilamentWebGL2Backend().unsupportedReason(webgpuBuild), '');
    assert.match(new FilamentWebGL2Backend().unsupportedReason(undefined), /not loaded/);
}

function testWebGPUCapableBuild() {
    const { Filament, calls } = fakeFilament({ webgpu: true, boundBackend: 4 });
    const created = createRenderBackendEngine({
        Filament, canvas: {}, profile, requested: 'filament-webgpu',
        webgpu: { getDevice: () => device, hasNavigatorGpu: () => true },
    });
    assert.equal(created.backend.kind, 'filament-webgpu');
    assert.equal(created.info.api, 'webgpu');
    assert.equal(created.info.fallbackReason, '');
    // The boot probe's device is handed over — no second requestDevice().
    assert.equal(calls[0].options.device, device);
    assert.equal(calls[0].options.backend, 4);
    assert.equal(calls[0].options.powerPreference, profile.webgl.powerPreference);
}

function testBuildThatIgnoresWebGPURequest() {
    const { Filament } = fakeFilament({ webgpu: true, boundBackend: 1 });
    const created = createRenderBackendEngine({
        Filament, canvas: {}, profile, requested: 'filament-webgpu',
        webgpu: { getDevice: () => device, hasNavigatorGpu: () => true },
    });
    assert.equal(created.backend.kind, 'filament-webgl2');
    assert.equal(created.info.api, 'webgl2');
    assert.match(created.info.fallbackReason, /bound WebGL2/);
}

function testWebGPUThrowSwapsCanvasAndRetries() {
    const { Filament, calls } = fakeFilament({ webgpu: true, throwOnWebGPU: true });
    const original = { id: 'claimed-by-webgpu' };
    const fresh = { id: 'fresh' };
    const created = createRenderBackendEngine({
        Filament, canvas: original, profile, requested: 'filament-webgpu',
        webgpu: { getDevice: () => device, hasNavigatorGpu: () => true },
        replaceCanvas: (c) => { assert.equal(c, original); return fresh; },
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].canvas, fresh, 'WebGL2 retry must not reuse a canvas a webgpu context claimed');
    assert.equal(created.canvas, fresh);
    assert.equal(created.info.api, 'webgl2');
    assert.match(created.info.fallbackReason, /WebGPU engine creation failed: no adapter for canvas/);
}

function testWebGL2FailurePropagates() {
    const Filament = { Engine: { create() { throw new Error('WebGL 2.0 is not supported'); } } };
    assert.throws(() => createRenderBackendEngine({
        Filament, canvas: {}, profile, requested: 'filament-webgl2', webgpu: { getDevice: () => null },
    }), /WebGL 2\.0/);
}

testRequestParsing();
testWebGL2Default();
testWebGPURequestOnTodaysBuildFallsBack();
testUnsupportedReasons();
testWebGPUCapableBuild();
testBuildThatIgnoresWebGPURequest();
testWebGPUThrowSwapsCanvasAndRetries();
testWebGL2FailurePropagates();
console.log('Render backend tests passed');
