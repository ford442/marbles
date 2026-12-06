import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    MapDocument,
    createEmptyMap,
    serializeMap,
    syncGoalsFromZones,
    syncCheckpointsFromZones,
    parseMapJson,
    serializeMapJson,
} from '../src/editor/map-document.ts';
import {
    cmdDeleteZones,
    cmdMoveZones,
    cmdPlaceZone,
    cmdRotateZones,
} from '../src/editor/map-commands.ts';
import { validateMap, collectWarnings } from '../src/editor/map-validator.ts';
import { createZoneFromStamp, STAMP_BY_ID, EDITOR_PRIMITIVE_STAMPS } from '../src/editor/stamps.ts';
import { mapDefToLevel } from '../src/editor/map-document.ts';
import { roundTripSession } from '../src/editor/editor-session.ts';
import {
    snapPosition,
    snapRotation,
    snapScalar,
    rotationStepRad,
} from '../src/editor/snap.ts';
import { collectMapAssetPaths } from '../src/editor/workshop-export.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function testEmptyMapValidates() {
    const map = createEmptyMap();
    syncGoalsFromZones(map);
    const payload = serializeMap(map);
    const result = validateMap(payload);
    assert.equal(result.valid, true, result.errors.join('; '));
}

function testBuildSimpleMapExport() {
    const map = createEmptyMap();
    map.id = 'editor_test_ramp';
    map.name = 'Editor Test Ramp';
    map.zones.push(createZoneFromStamp(STAMP_BY_ID.track, { x: 0, y: 3, z: 5 }));
    map.zones.push(createZoneFromStamp(STAMP_BY_ID.goal, { x: 0, y: 0.25, z: 20 }));
    syncGoalsFromZones(map);

    const json = serializeMapJson(map);
    const roundTrip = parseMapJson(json);
    assert.equal(roundTrip.zones.length, 3);
    assert.equal(roundTrip.goals.length, 1);

    const validation = validateMap(roundTrip);
    assert.equal(validation.valid, true, validation.errors.join('; '));

    const level = mapDefToLevel(roundTrip);
    assert.equal(level.source, 'editor');
    assert.ok(level.zones.length >= 3);
}

function testRotYFloorExport() {
    const map = createEmptyMap();
    map.zones[0].rotY = 0.5;
    const result = validateMap(serializeMap(map));
    assert.equal(result.valid, true, result.errors.join('; '));
}

function testTutorialStillValid() {
    const tutorial = JSON.parse(
        fs.readFileSync(path.join(__dirname, '../assets/maps/tutorial.json'), 'utf-8')
    );
    const result = validateMap(tutorial);
    assert.equal(result.valid, true, result.errors.join('; '));
}

function testUndoPlaceAndDelete() {
    const doc = new MapDocument(createEmptyMap());
    const initialCount = doc.map.zones.length;

    doc.execute(cmdPlaceZone(doc.map, createZoneFromStamp(STAMP_BY_ID.track, { x: 1, y: 2, z: 3 })));
    assert.equal(doc.map.zones.length, initialCount + 1);
    assert.ok(doc.canUndo());

    doc.undo();
    assert.equal(doc.map.zones.length, initialCount);
    assert.ok(doc.canRedo());

    doc.redo();
    assert.equal(doc.map.zones.length, initialCount + 1);

    doc.execute(cmdDeleteZones(doc.map, [doc.map.zones.length - 1]));
    assert.equal(doc.map.zones.length, initialCount);
    doc.undo();
    assert.equal(doc.map.zones.length, initialCount + 1);
}

function testUndoMoveAndRotate() {
    const doc = new MapDocument(createEmptyMap());
    doc.execute(cmdPlaceZone(doc.map, createZoneFromStamp(STAMP_BY_ID.floor, { x: 0, y: 0, z: 0 })));
    const idx = doc.map.zones.length - 1;
    const startX = doc.map.zones[idx].pos.x;

    doc.execute(cmdMoveZones(doc.map, [idx], { x: 2 }));
    assert.equal(doc.map.zones[idx].pos.x, startX + 2);

    doc.undo();
    assert.equal(doc.map.zones[idx].pos.x, startX);

    doc.execute(cmdRotateZones(doc.map, [idx], Math.PI / 4));
    assert.ok(Math.abs(doc.map.zones[idx].rotY - Math.PI / 4) < 0.001);
    doc.undo();
    assert.equal(doc.map.zones[idx].rotY || 0, 0);
}

function testCheckpointSync() {
    const map = createEmptyMap();
    map.zones.push(createZoneFromStamp(STAMP_BY_ID.checkpoint, { x: 5, y: 0, z: 10 }));
    syncCheckpointsFromZones(map);
    assert.equal(map.checkpoints.length, 1);
    assert.equal(map.checkpoints[0].id, 1);
    assert.ok(map.checkpoints[0].range);

    const payload = serializeMap(map);
    const result = validateMap(payload);
    assert.equal(result.valid, true, result.errors.join('; '));
}

function testSchemaRoundTripV2Stamps() {
    const map = createEmptyMap();
    map.id = 'editor_v2_roundtrip';
    map.medals = { goldTime: 30, silverTime: 45, bronzeTime: 60, parTime: 35 };
    map.zones.push(createZoneFromStamp(STAMP_BY_ID.checkpoint, { x: 0, y: 0, z: 5 }));
    map.zones.push(createZoneFromStamp(STAMP_BY_ID.collectible, { x: 2, y: 1, z: 8 }));
    map.zones.push(createZoneFromStamp(STAMP_BY_ID.grapple_anchor, { x: -3, y: 2, z: 12 }));
    map.zones.push(createZoneFromStamp(STAMP_BY_ID.model_neon_showcase, { x: 0, y: 3, z: 15 }));
    syncGoalsFromZones(map);
    syncCheckpointsFromZones(map);

    const json = serializeMapJson(map);
    const roundTrip = parseMapJson(json);
    const validation = validateMap(roundTrip);
    assert.equal(validation.valid, true, validation.errors.join('; '));
    assert.equal(roundTrip.zones.length, 5);
    assert.ok(roundTrip.zones.some((z) => z.type === 'collectible'));
    assert.ok(roundTrip.zones.some((z) => z.type === 'grapple_anchor'));
    assert.ok(roundTrip.zones.some((z) => z.type === 'model'));
    assert.equal(roundTrip.medals.goldTime, 30);
}

function testSnapHelpers() {
    assert.equal(snapScalar(1.3, 1, true), 1);
    assert.equal(snapScalar(1.3, 0.5, true), 1.5);
    const pos = snapPosition({ x: 1.2, y: 2.7, z: -0.4 }, 1, true);
    assert.equal(pos.x, 1);
    assert.equal(pos.y, 3);
    assert.equal(snapRotation(Math.PI / 20, 15, true), Math.PI / 12);
    assert.equal(rotationStepRad(45), Math.PI / 4);
}

function testPlaytestSessionRoundTrip() {
    const session = {
        mapJson: serializeMapJson(createEmptyMap()),
        selectedIndices: [0],
        camera: {
            mode: 'topdown',
            target: { x: 1, y: 0, z: 2 },
            zoom: 40,
            orbitYaw: 0.5,
            orbitPitch: 0.6,
            orbitRadius: 50,
        },
    };
    const restored = roundTripSession(session);
    assert.equal(restored.selectedIndices[0], 0);
    assert.equal(restored.camera.mode, 'topdown');
}

function testValidatorWarnsOnUnknownZoneType() {
    const map = createEmptyMap();
    map.zones.push({ type: 'not_a_real_zone_type', pos: { x: 0, y: 0, z: 0 } });
    syncGoalsFromZones(map);
    const payload = serializeMap(map);

    const result = validateMap(payload);
    assert.equal(result.valid, true, 'unknown zone type should not fail schema validation');
    assert.ok(result.warnings.some((w) => w.includes('not_a_real_zone_type')));
}

function testValidatorWarnsOnModelZoneMissingModelRef() {
    const map = createEmptyMap();
    map.zones.push({ type: 'model', pos: { x: 0, y: 0, z: 0 } });
    const warnings = collectWarnings(serializeMap(map));
    assert.ok(warnings.some((w) => w.includes('no "model" reference')));
}

function testValidatorNoWarningsOnCleanMap() {
    const map = createEmptyMap();
    syncGoalsFromZones(map);
    const result = validateMap(serializeMap(map));
    assert.equal(result.warnings.length, 0);
}

function testWorkshopAssetPaths() {
    const map = createEmptyMap();
    map.zones.push(createZoneFromStamp(STAMP_BY_ID.model_neon_showcase, { x: 0, y: 0, z: 0 }));
    const paths = collectMapAssetPaths(map);
    assert.ok(paths.includes('tracks/neon_showcase.glb'));
    assert.ok(paths.includes('tracks/neon_showcase_lod1.glb'));
}

function testPrimitiveStampsAndV2RoundTrip() {
    const doc = new MapDocument();
    for (const stamp of EDITOR_PRIMITIVE_STAMPS) {
        doc.execute(cmdPlaceZone(doc.map, createZoneFromStamp(stamp, { x: 1, y: 0, z: 2 })));
    }
    assert.equal(doc.map.schemaVersion, 2, 'placing a primitive upgrades the map to v2');
    const ramp = doc.map.zones.findIndex((z) => z.type === 'ramp');
    const mover = doc.map.zones.findIndex((z) => z.type === 'mover');
    const fromBefore = { ...doc.map.zones[ramp].from };
    doc.execute(cmdMoveZones(doc.map, [ramp, mover], { x: 3 }));
    assert.equal(doc.map.zones[ramp].from.x, fromBefore.x + 3, 'moving a ramp shifts from/to');
    assert.equal(doc.map.zones[mover].path[1].x, 1 + 6 + 3, 'moving a mover shifts its path');
    doc.execute(cmdRotateZones(doc.map, [ramp], Math.PI / 2));
    assert.ok(Math.abs(doc.map.zones[ramp].to.z - doc.map.zones[ramp].from.z) < 1e-9, 'a quarter turn swings the ramp onto +X');
    const result = validateMap(serializeMap(doc.map));
    assert.deepEqual(result.errors, [], 'primitive stamps export a schema-valid v2 map');

    // Shipped v2 maps (array vec3s, a single `goal` volume) survive import → export.
    const json = fs.readFileSync(path.join(__dirname, '..', 'assets', 'maps', 'quantum_core.json'), 'utf8');
    const out = serializeMap(parseMapJson(json));
    assert.ok(out.goal && !out.goals, 'keeps the v2 goal volume');
    assert.ok(out.solution?.inputs.length, 'keeps the recorded solution');
    assert.deepEqual(validateMap(out).errors, []);
}

testEmptyMapValidates();
testBuildSimpleMapExport();
testRotYFloorExport();
testTutorialStillValid();
testUndoPlaceAndDelete();
testUndoMoveAndRotate();
testCheckpointSync();
testSchemaRoundTripV2Stamps();
testSnapHelpers();
testPlaytestSessionRoundTrip();
testWorkshopAssetPaths();
testValidatorWarnsOnUnknownZoneType();
testValidatorWarnsOnModelZoneMissingModelRef();
testValidatorNoWarningsOnCleanMap();
testPrimitiveStampsAndV2RoundTrip();
console.log('Map editor tests passed');

// ── Editor v2: gizmo, gameplay primitives, solutions, autopilot check ───────
{
    const { pickGizmoHandle, gizmoDelta, GIZMO_ARM } = await import('../src/editor/gizmo.ts');
    const a = { x: 10, y: 2, z: -4 };
    assert.equal(pickGizmoHandle(a, { x: 10.2, z: -4.1 }), 'xz', 'centre square');
    assert.equal(pickGizmoHandle(a, { x: 10.2, z: -4.1 }, 1, true), 'y', 'Alt on the centre drags height');
    assert.equal(pickGizmoHandle(a, { x: 10 + GIZMO_ARM - 0.2, z: -3.8 }), 'x', 'X arm');
    assert.equal(pickGizmoHandle(a, { x: 10.3, z: -4 + GIZMO_ARM }), 'z', 'Z arm');
    assert.equal(pickGizmoHandle(a, { x: 6, z: -4 }), null, 'behind the arms misses');
    assert.equal(pickGizmoHandle(a, { x: 10 + 2 * GIZMO_ARM, z: -4 }, 2), 'x', 'arms scale with zoom');
    const snap = { enabled: true, gridSize: 1 };
    const start = { x: 0, z: 0, screenY: 300 };
    assert.deepEqual(gizmoDelta('x', start, { x: 2.6, z: 5, screenY: 0 }, snap), { x: 3, y: 0, z: 0 }, 'X arm: x only, snapped');
    assert.deepEqual(gizmoDelta('z', start, { x: 2.6, z: -1.4, screenY: 0 }, snap), { x: 0, y: 0, z: -1 });
    assert.deepEqual(gizmoDelta('xz', start, { x: 1.2, z: 1.7, screenY: 0 }, snap), { x: 1, y: 0, z: 2 });
    assert.deepEqual(gizmoDelta('y', start, { x: 9, z: 9, screenY: 260 }, snap), { x: 0, y: 2, z: 0 }, 'dragging up raises');
    assert.deepEqual(gizmoDelta('xz', start, { x: 1.2, z: 1.7, screenY: 0 }, { enabled: false, gridSize: 1 }), { x: 1.2, y: 0, z: 1.7 });
}

{
    const { solutionKey } = await import('../src/editor/map-document.ts');
    const map = createEmptyMap();
    const key = solutionKey(serializeMap(map));
    map.name = 'Renamed';
    map.medals = { gold: 10, silver: 20, bronze: 30 };
    assert.equal(solutionKey(serializeMap(map)), key, 'metadata edits keep the solution valid');
    const doc = new MapDocument(map);
    doc.execute(cmdMoveZones(map, [0], { x: 1 }));
    assert.notEqual(solutionKey(serializeMap(map)), key, 'moving geometry invalidates the solution');
}

{
    // Gameplay primitive stamps place schema-valid v2 zones; move/rotate keep them valid.
    const map = createEmptyMap();
    const doc = new MapDocument(map);
    for (const id of ['prim_boost_pad', 'prim_teleporter', 'prim_magnet', 'prim_rail']) {
        doc.execute(cmdPlaceZone(map, createZoneFromStamp(STAMP_BY_ID[id], { x: 4, y: 0, z: 2 })));
    }
    syncGoalsFromZones(map);
    let result = validateMap(serializeMap(map));
    assert.equal(result.valid, true, result.errors.join('; '));
    assert.equal(map.schemaVersion, 2);
    const idx = map.zones.map((z, i) => i).slice(-4);
    doc.execute(cmdMoveZones(map, idx, { x: 2, y: 1, z: -3 }));
    const tele = map.zones.find((z) => z.type === 'teleporter');
    assert.deepEqual([tele.pos.x, tele.exit.z], [6, 11], 'a teleporter moves its entrance and exit together');
    doc.execute(cmdRotateZones(map, idx, Math.PI / 2));
    const rail = map.zones.find((z) => z.type === 'rail');
    assert.ok(Math.abs(rail.path[1].x - (rail.path[0].x + 12)) < 1e-9 && Math.abs(rail.path[1].z - rail.path[0].z) < 1e-9,
        'rotating a rail swings its path about the first point');
    assert.equal(map.zones.find((z) => z.type === 'magnet').rot, undefined, 'magnets get no rot (closed schema)');
    result = validateMap(serializeMap(map));
    assert.equal(result.valid, true, `still valid after move/rotate: ${result.errors.join('; ')}`);
}

{
    // The editor's autopilot check proves a simple map winnable, and its
    // publish solution is exactly what the server verifier accepts.
    const { checkMapWinnable } = await import('../src/editor/autopilot-check.ts');
    const { verifyRun } = await import('../server/verify-run.ts');
    const map = createEmptyMap();
    map.zones.push({ type: 'goal', pos: { x: 0, y: -1.5, z: 10 } });
    syncGoalsFromZones(map);
    const payload = serializeMap(map);
    const report = await checkMapWinnable(payload);
    assert.equal(report.solved, true, report.reason ?? '');
    assert.deepEqual(report.staticProblems, []);
    assert.ok(report.track?.startsWith('m3i1:'), 'a publish solution track');
    const verdict = await verifyRun({ map: JSON.parse(JSON.stringify(payload)), marbleId: report.marbleId, inputs: report.track, claimedSteps: report.steps });
    assert.equal(verdict.ok, true, verdict.reason ?? '');
    assert.equal(verdict.steps, report.steps);

    const fromHere = await checkMapWinnable(payload, { from: { x: 0, y: 2, z: 5 } });
    assert.equal(fromHere.solved, true, 'from a point closer to the goal');
    assert.equal(fromHere.track, null, 'a run from a custom start is never a publish solution');

    const noGoalFloor = serializeMap(createEmptyMap());
    noGoalFloor.goals = [{ id: 1, range: { x: [-2, 2], y: [0, 2], z: [200, 204] } }];
    const unwinnable = await checkMapWinnable(noGoalFloor, { maxSteps: 900 });
    assert.equal(unwinnable.solved, false);
    assert.match(unwinnable.reason, /autopilot didn't reach the goal/);
}
console.log('Map editor v2 tests passed');
