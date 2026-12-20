/**
 * PWA tier classification (scripts/pwa/tiers.mjs) and asset hashing.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classify, reachableChunks } from '../scripts/pwa/tiers.mjs';
import { computeAssetHashes, hashedName } from '../scripts/pwa/vite-plugin-marbles-pwa.mjs';
import { hashedAssetPath } from '../src/assets/asset-hash.ts';

console.log('test_pwa_tiers.js');

const f = (p, size = 100) => ({ path: p, size });
const hashes = {
    'manifest.json': 'aaaaaaaa',
    'maps/a.json': 'bbbbbbbb',
    'maps/b.json': 'cccccccc',
    'environments/neon.ibl.ktx': 'dddddddd',
    'environments/neon.skybox.ktx': 'eeeeeeee',
    'environments/default.ibl.ktx': '11111111',
    'tracks/t.glb': '22222222',
    'marbles/red.json': '33333333',
};
const hashed = (logical) => (hashes[logical] ? hashedName(logical, hashes[logical]) : undefined);
const files = [
    f('index.html'), f('manifest.webmanifest'), f('filament.wasm', 5000), f('baked_color.filmat'), f('baked_procedural.filament'),
    f('custom.mat'), f('packs.json'), f('version.json'), f('sw.js'), f('bundle-stats.json'), f('screenshots/x.png'),
    f('wasm/marble_physics.wasm'), f('wasm/mesh_tools.wasm'),
    f('assets/index-AAAA.js'), f('assets/rapier-browser-BBBB.js'), f('assets/zone-CCCC.js'), f('assets/editor-DDDD.js'),
    f('assets/editor-dep-EEEE.js'), f('assets/autopilot-worker-FFFF.js'), f('assets/autopilot-zone-GGGG.js'),
    f('assets/physics-worker-HHHH.js'), f('assets/style-IIII.css'),
    f(`assets/${hashed('manifest.json')}`), f(`assets/${hashed('maps/a.json')}`), f(`assets/${hashed('maps/b.json')}`),
    f(`assets/${hashed('environments/neon.ibl.ktx')}`), f(`assets/${hashed('environments/neon.skybox.ktx')}`),
    f(`assets/${hashed('environments/default.ibl.ktx')}`), f(`assets/${hashed('tracks/t.glb')}`),
    f(`assets/${hashed('marbles/red.json')}`), f('assets/schemas/map.schema.json'),
];
const graph = {
    'assets/index-AAAA.js': { imports: ['assets/rapier-browser-BBBB.js'], dynamicImports: ['assets/zone-CCCC.js', 'assets/editor-DDDD.js'], facadeModuleId: '/index.html' },
    'assets/rapier-browser-BBBB.js': { imports: [], dynamicImports: [] },
    'assets/zone-CCCC.js': { imports: [], dynamicImports: [], facadeModuleId: '/src/zones/zone.js' },
    'assets/editor-DDDD.js': { imports: ['assets/editor-dep-EEEE.js'], dynamicImports: [], facadeModuleId: '/src/editor/index.ts' },
    'assets/editor-dep-EEEE.js': { imports: [], dynamicImports: [] },
};
const maps = {
    a: { file: `assets/${hashed('maps/a.json')}`, environment: 'neon', models: ['tracks/t.glb'] },
    b: { file: `assets/${hashed('maps/b.json')}` },
};
const chapters = [{ id: 'one', name: 'One', levels: ['a'] }, { id: 'two', name: 'Two', levels: ['b'] }];

const t = classify({ files, graph, entry: 'assets/index-AAAA.js', chapters, maps, hashed });
const paths = (list) => list.map((x) => x.path);

// The editor subtree is excluded from the game's reachable set, workers and schemas are not shell.
const { staticSet, gameSet } = reachableChunks(graph, 'assets/index-AAAA.js', /\/src\/editor\//);
assert.deepEqual([...staticSet].sort(), ['assets/index-AAAA.js', 'assets/rapier-browser-BBBB.js']);
assert.ok(gameSet.has('assets/zone-CCCC.js') && !gameSet.has('assets/editor-DDDD.js') && !gameSet.has('assets/editor-dep-EEEE.js'));

const shell = paths(t.shell);
for (const p of ['index.html', 'filament.wasm', 'baked_color.filmat', 'packs.json', 'assets/index-AAAA.js', 'assets/rapier-browser-BBBB.js',
    'assets/physics-worker-HHHH.js', 'assets/style-IIII.css', `assets/${hashed('manifest.json')}`, `assets/${hashed('marbles/red.json')}`,
    `assets/${hashed('environments/default.ibl.ktx')}`, 'wasm/marble_physics.wasm']) {
    assert.ok(shell.includes(p), `${p} should be in the shell`);
}
for (const p of ['version.json', 'sw.js', 'baked_procedural.filament', 'custom.mat', 'assets/zone-CCCC.js', 'assets/editor-DDDD.js', `assets/${hashed('maps/a.json')}`]) {
    assert.ok(!shell.includes(p), `${p} must not be in the shell`);
}
assert.deepEqual(paths(t.common), ['assets/zone-CCCC.js']);
assert.deepEqual(paths(t.editor).sort(), [
    'assets/autopilot-worker-FFFF.js', 'assets/autopilot-zone-GGGG.js', 'assets/editor-DDDD.js', 'assets/editor-dep-EEEE.js',
    'assets/schemas/map.schema.json', 'wasm/mesh_tools.wasm',
].sort());
assert.deepEqual(paths(t.packs[0].files).sort(), [
    `assets/${hashed('environments/neon.ibl.ktx')}`, `assets/${hashed('environments/neon.skybox.ktx')}`,
    `assets/${hashed('maps/a.json')}`, `assets/${hashed('tracks/t.glb')}`,
].sort());
assert.deepEqual(paths(t.packs[1].files), [`assets/${hashed('maps/b.json')}`]);
assert.ok(t.boot.some((x) => x.path === 'filament.wasm') && !t.boot.some((x) => x.path === 'assets/physics-worker-HHHH.js'));
// Every file is placed exactly once or reported.
assert.deepEqual(paths(t.unassigned), ['baked_procedural.filament']);

// Hashing: stable, content-addressed, extension-preserving.
assert.equal(hashedName('maps/a.json', 'abcd1234'), 'maps/a.abcd1234.json');
assert.equal(hashedName('environments/x.ibl.ktx', 'abcd1234'), 'environments/x.ibl.abcd1234.ktx');
assert.equal(hashedAssetPath('maps/a.json', { 'maps/a.json': 'abcd1234' }), 'maps/a.abcd1234.json');
assert.equal(hashedAssetPath('maps/unknown.json', {}), 'maps/unknown.json');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pwa-hash-'));
try {
    fs.mkdirSync(path.join(dir, 'maps'));
    fs.writeFileSync(path.join(dir, 'maps', 'a.json'), '{"a":1}');
    fs.writeFileSync(path.join(dir, 'README.md'), 'skipped');
    const one = computeAssetHashes(dir);
    assert.deepEqual(Object.keys(one), ['maps/a.json']);
    fs.writeFileSync(path.join(dir, 'maps', 'a.json'), '{"a":2}');
    assert.notEqual(computeAssetHashes(dir)['maps/a.json'], one['maps/a.json']);
} finally {
    fs.rmSync(dir, { recursive: true, force: true });
}

console.log('  ok');
