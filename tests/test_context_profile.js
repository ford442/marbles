import assert from 'node:assert/strict';
import {
    buildContextProfile,
    getAntiAliasingProfile,
    resolveDeviceClass,
    DEFAULT_MSAA_SAMPLE_COUNT,
} from '../src/rendering/context-profile.js';
import {
    getPostFxQualityFlags,
    getWebGLContextOptions,
    resolveContextProfile,
    toWebGPUPowerPreference,
} from '../src/rendering-defaults.js';

const DESKTOP = { isMobile: false, prefersLowPower: false, isSafari: false };
const DESKTOP_LOW = { isMobile: false, prefersLowPower: true, isSafari: false };
const MOBILE = { isMobile: true, prefersLowPower: true, isSafari: false };

function testDeviceClass() {
    assert.equal(resolveDeviceClass(DESKTOP), 'desktop');
    assert.equal(resolveDeviceClass(DESKTOP_LOW), 'desktop-low');
    assert.equal(resolveDeviceClass(MOBILE), 'mobile');
}

function testWebGPUFollowsWebGL() {
    // The adapter preference is derived from the WebGL half, so both APIs
    // always ask for the same GPU.
    for (const platform of [DESKTOP, DESKTOP_LOW, MOBILE]) {
        for (const quality of ['low', 'medium', 'high', 'ultra']) {
            const profile = buildContextProfile({ quality, platform });
            assert.equal(profile.webgpu.powerPreference, toWebGPUPowerPreference(profile.webgl.powerPreference));
            assert.equal(profile.quality, quality);
        }
    }
    assert.deepEqual(buildContextProfile({ quality: 'medium', platform: MOBILE }).webgpu, { powerPreference: 'low-power' });
    assert.deepEqual(buildContextProfile({ quality: 'ultra', platform: DESKTOP }).webgpu, { powerPreference: 'high-performance' });
}

function testLegacyWrapperMatchesProfile() {
    for (const quality of ['low', 'medium', 'high', 'ultra']) {
        assert.deepEqual(getWebGLContextOptions(quality, DESKTOP), buildContextProfile({ quality, platform: DESKTOP }).webgl);
    }
}

function testUnknownTierNormalizes() {
    assert.equal(buildContextProfile({ quality: 'bogus', platform: DESKTOP }).quality, 'medium');
    assert.equal(buildContextProfile({ quality: 'HIGH', platform: DESKTOP }).quality, 'high');
}

function testAntiAliasingSingleSource() {
    for (const quality of ['low', 'medium', 'high', 'ultra']) {
        const aa = getAntiAliasingProfile(quality);
        // Never both, never neither.
        assert.notEqual(aa.msaa.enabled, aa.taa.enabled, quality);
        assert.equal(aa.msaa.sampleCount, DEFAULT_MSAA_SAMPLE_COUNT);
        assert.equal(getPostFxQualityFlags(quality).taaEnabled, aa.taa.enabled, quality);
        assert.deepEqual(buildContextProfile({ quality, platform: DESKTOP }).antiAliasing, aa);
        // Canvas MSAA would double the cost of Filament's own AA.
        assert.equal(buildContextProfile({ quality, platform: DESKTOP }).webgl.antialias, false);
    }
    assert.equal(getAntiAliasingProfile('low').msaa.enabled, true);
    assert.equal(getAntiAliasingProfile('high').taa.enabled, true);
    // Fresh objects: a caller mutating one cannot leak into the next.
    assert.notEqual(getAntiAliasingProfile('high').taa, getAntiAliasingProfile('high').taa);
}

function testResolveAppliesDevOverridesToBothApis() {
    globalThis.window = { location: { search: '?glPowerPreference=low-power&glDesynchronized=0' } };
    try {
        const profile = resolveContextProfile({ quality: 'high', platform: DESKTOP });
        assert.equal(profile.webgl.powerPreference, 'low-power');
        assert.equal(profile.webgl.desynchronized, false);
        assert.deepEqual(profile.webgpu, { powerPreference: 'low-power' });

        const simple = resolveContextProfile({ quality: 'high', platform: DESKTOP, forSimpleDebug: true });
        assert.equal(simple.webgl.preserveDrawingBuffer, true);

        globalThis.window = { location: { search: '?glPowerPreference=default' } };
        assert.deepEqual(resolveContextProfile({ quality: 'high', platform: DESKTOP }).webgpu, {});
    } finally {
        delete globalThis.window;
    }
}

testDeviceClass();
testWebGPUFollowsWebGL();
testLegacyWrapperMatchesProfile();
testUnknownTierNormalizes();
testAntiAliasingSingleSource();
testResolveAppliesDevOverridesToBothApis();
console.log('Context profile tests passed');
