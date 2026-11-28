import assert from 'node:assert/strict';
import {
    getWebGLContextOptions,
    getSimpleDebugWebGLContextOptions,
    applyDevWebGLContextOverrides,
    detectPlatformProfile,
} from '../src/rendering-defaults.js';

function testLowTier() {
    const opts = getWebGLContextOptions('low', { isMobile: false, prefersLowPower: true });
    assert.equal(opts.powerPreference, 'low-power');
    assert.equal(opts.antialias, false);
    assert.equal(opts.alpha, false);
    assert.equal(opts.desynchronized, false);
}

function testMediumDesktop() {
    const opts = getWebGLContextOptions('medium', { isMobile: false, prefersLowPower: false, isSafari: false });
    assert.equal(opts.powerPreference, 'high-performance');
    assert.equal(opts.desynchronized, true);
    assert.equal(opts.antialias, false);
}

function testUltraStability() {
    const opts = getWebGLContextOptions('ultra', { isMobile: false, prefersLowPower: false });
    assert.equal(opts.powerPreference, 'high-performance');
    assert.equal(opts.desynchronized, false);
}

function testMobileProfile() {
    // Mobile: low-latency present + efficiency GPU on every tier.
    for (const tier of ['low', 'medium', 'high', 'ultra']) {
        const opts = getWebGLContextOptions(tier, { isMobile: true, prefersLowPower: true, isSafari: false });
        assert.equal(opts.desynchronized, true, tier);
        assert.equal(opts.powerPreference, 'low-power', tier);
        assert.equal(opts.antialias, false, tier);
    }
    // iOS Safari keeps the compositor-synchronised path.
    const safari = getWebGLContextOptions('high', { isMobile: true, prefersLowPower: true, isSafari: true });
    assert.equal(safari.desynchronized, false);
    assert.equal(safari.powerPreference, 'low-power');
}

function testSimpleDebugPreserveBuffer() {
    const opts = getSimpleDebugWebGLContextOptions('medium');
    assert.equal(opts.preserveDrawingBuffer, true);
    assert.equal(opts.antialias, false);
}

function testDevOverrides() {
    const base = getWebGLContextOptions('ultra');
    globalThis.window = {
        location: { search: '?glDesynchronized=1&glPowerPreference=low-power&glAlpha=1' },
    };

    const withDev = applyDevWebGLContextOverrides(base);
    assert.equal(withDev.desynchronized, true);
    assert.equal(withDev.powerPreference, 'low-power');
    assert.equal(withDev.alpha, true);

    delete globalThis.window;
    assert.equal(typeof detectPlatformProfile().isMobile, 'boolean');
}

testLowTier();
testMediumDesktop();
testUltraStability();
testMobileProfile();
testSimpleDebugPreserveBuffer();
testDevOverrides();
console.log('WebGL context option tests passed');
