import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const compatEntry = require.resolve('@dimforge/rapier3d-compat');
const browserPackage = require.resolve('@dimforge/rapier3d/package.json');
const browserDir = path.dirname(browserPackage);
const compatDir = path.dirname(compatEntry);
const compatPackage = JSON.parse(fs.readFileSync(path.join(compatDir, '..', 'package.json'), 'utf8'));
const browserVersion = JSON.parse(fs.readFileSync(browserPackage, 'utf8')).version;
assert.equal(browserVersion, compatPackage.version, 'Browser and Node Rapier versions must match');

const source = fs.readFileSync(path.join(compatDir, 'rapier.mjs'), 'utf8');
const embeddedWasm = source.match(/AGFzbQEAAA[A-Za-z0-9+/=]+/);
assert.ok(embeddedWasm, 'Could not find the compat package’s embedded WASM');
const browserWasm = fs.readFileSync(path.join(browserDir, 'rapier_wasm3d_bg.wasm'));
assert.ok(Buffer.from(embeddedWasm[0], 'base64').equals(browserWasm),
    'Browser and Node Rapier WASM binaries differ');
console.log(`Rapier ${browserVersion}: browser and Node WASM binaries are identical`);
