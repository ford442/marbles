/**
 * Marble catalog as data (#451 Part E): assets/marbles/*.json is the source of
 * truth, src/marbles_data.js is generated from it, the restitution rule holds
 * (≤ 1 outside the bouncyCap list), only 1 + rivals marbles spawn, and locked
 * or premium marbles can't be selected.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { marblesInfo } from '../src/marbles_data.js';
import {
    BOUNCY_CAP_HARD_MAX, DEFAULT_MARBLE_ID, MAX_RESTITUTION, bouncyCapLimits, findCatalogProblems,
} from '../src/marbles/catalog-format.js';
import {
    MAX_RIVALS, SELECTED_MARBLE_STORAGE_KEY, getSelectedMarbleId, isMarbleUnlocked,
    resolveSpawnRoster, selectMarble,
} from '../src/marbles/selection.js';
import { loadCatalog, marbleFilesOnDisk, OUTPUT_PATH, renderMarblesData } from '../scripts/generate-marbles-data.mjs';
import { HeadlessGame, initHeadlessRapier } from '../src/game/headless/headless-level.js';
import { MarbleRegistry } from '../src/game/systems/marble-registry.js';

console.log('test_marbles.js');

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const byName = (name) => marblesInfo.find((m) => m.name === name);

// ── Generated file is current and the catalog is clean ──────────────────────
{
    const { infos, problems } = loadCatalog();
    assert.deepEqual(problems, [], 'catalog problems');
    assert.equal(fs.readFileSync(OUTPUT_PATH, 'utf8'), renderMarblesData(infos), 'src/marbles_data.js is stale: npm run gen:marbles');
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'assets', 'manifest.json'), 'utf8'));
    assert.equal(marblesInfo.length, Object.keys(manifest.marbles).length, 'one generated entry per manifest marble');
    assert.equal(marbleFilesOnDisk().length, marblesInfo.length, 'every marble JSON file is in the manifest');
    assert.equal(marblesInfo.length, 95, '87 ported JS marbles (9 merged into existing JSON) + 16 JSON marbles + nebula_smasher_core');
}

// ── No id / name collisions ─────────────────────────────────────────────────
{
    const ids = marblesInfo.map((m) => m.id);
    const names = marblesInfo.map((m) => m.name.toLowerCase());
    assert.equal(new Set(ids).size, ids.length, 'unique ids');
    assert.equal(new Set(names).size, names.length, 'unique names');
    // The old Void Walker clash: the JSON shadow_ninja and the premium JS marble are distinct.
    assert.equal(marblesInfo.find((m) => m.id === 'shadow_ninja')?.name, 'Shadow Ninja');
    assert.equal(marblesInfo.find((m) => m.id === 'void_walker')?.name, 'Void Walker');

    const def = (id, name, restitution = 0.5) => ({ def: { id, name, physics: { restitution } } });
    const dupId = findCatalogProblems([def('a', 'A'), def('a', 'B')]);
    assert.ok(dupId.some((p) => p.includes('id collision')), 'generator rejects duplicate ids');
    const dupName = findCatalogProblems([def('a', 'Same'), def('b', 'same')]);
    assert.ok(dupName.some((p) => p.includes('name collision')), 'generator rejects duplicate names (case-insensitive)');
}

// ── Restitution ≤ 1 unless listed in _bouncy-cap.json (≤ 1.5) ────────────────
{
    const capFile = JSON.parse(fs.readFileSync(path.join(ROOT, 'assets', 'marbles', '_bouncy-cap.json'), 'utf8'));
    const cap = bouncyCapLimits(capFile);
    assert.ok(Object.keys(cap).length > 0 && Object.keys(cap).length <= 40, 'bouncyCap has at most 40 explicit exceptions');
    const hasCompatibilityReason = (reason, marble) => typeof reason === 'string'
        && reason.includes(marble.name)
        && reason.includes(`original catalog restitution ${marble.restitution}`)
        && /ranked replay/i.test(reason)
        && /leaderboard physics/i.test(reason)
        && /rebalance.*ranked (version|epoch)/i.test(reason);
    assert.ok(!hasCompatibilityReason('Legacy hardcoded value ported exactly.', { name: 'Example', restitution: 1.2 }));
    assert.ok(!hasCompatibilityReason('Preserve Example original catalog restitution 1.3 for ranked replay and leaderboard physics; rebalance requires a ranked version.', { name: 'Example', restitution: 1.2 }));
    for (const id of Object.keys(cap)) {
        const marble = marblesInfo.find((m) => m.id === id);
        assert.ok(marble && marble.restitution > MAX_RESTITUTION, `${id}: remove unused exception`);
        assert.ok(hasCompatibilityReason(capFile[id]?.reason, marble), `${id}: explain the original value and ranked compatibility`);
    }
    for (const m of marblesInfo) {
        const limit = cap[m.id] ?? MAX_RESTITUTION;
        assert.ok((m.restitution ?? 0.5) <= limit, `${m.id}: restitution ${m.restitution} > ${limit}`);
        assert.ok(limit <= BOUNCY_CAP_HARD_MAX);
    }
    const def = (restitution) => [{ def: { id: 'x', name: 'X', physics: { restitution } } }];
    assert.ok(findCatalogProblems(def(1.2)).length > 0, '1.2 without a bouncyCap entry fails');
    assert.deepEqual(findCatalogProblems(def(1.2), { bouncyCap: { x: 1.4 } }), [], 'listed marble may exceed 1.0');
    assert.ok(findCatalogProblems(def(1.45), { bouncyCap: { x: 1.4 } }).length > 0, 'its own cap still applies');
    assert.ok(findCatalogProblems(def(1.2), { bouncyCap: { x: 2 } }).length > 0, 'cap above the hard max is rejected');
    // Frozen shipped values: changing them changes replay and leaderboard physics.
    const originalRestitution = {
        super_bouncy: 1.5, hyper_bouncing_prism: 1.5, astral_jumper: 1.5,
        purple_heavy: 1.2, volcanic_magma: 1.5, plasma: 1.1, quantum_anomaly: 1.5,
        ethereal_juggernaut: 1.2, alien_tech: 1.5, nova: 1.2, quasar: 1.5,
        plasma_core: 1.1, aether: 1.5, radiant_spark: 1.3, supernova: 1.4,
        galactic_core: 1.2, pulsar_crystal: 1.5, thunderbolt: 1.5, echo_prism: 1.2,
        sapphire_bullet: 1.2, phantom_glass: 1.5, aegis_diamond: 1.5, omega_titan: 1.5,
        infinity_glass: 1.5, quantum_phoenix: 1.5, nebula_smasher: 1.5, cosmic_prism: 1.5,
        chronos_jewel: 1.5, starlight_ruby: 1.5, celestial_juggernaut: 1.5, galactic_titan: 1.5,
        quantum_leviathan: 1.5, quantum_obliterator: 1.5, celestial_singularity: 1.5,
        astral_behemoth: 1.5, aetherium_catalyst: 1.5, vortex_annihilator: 1.5,
        astro_smasher: 1.5, radiant_nova: 1.5, nebula_smasher_core: 1.5,
    };
    for (const [id, restitution] of Object.entries(originalRestitution)) {
        assert.equal(marblesInfo.find((m) => m.id === id)?.restitution, restitution, `${id}: preserve ranked physics`);
    }
}

// ── Ported roster keeps its look ────────────────────────────────────────────
{
    assert.equal(byName('Digital Cube')?.geometry, 'cube');
    assert.equal(byName('Chameleon')?.rainbow, true);
    assert.ok(byName('Sun')?.emissive && byName('Sun').lightIntensity === 60000, 'emissive intensity is a ×10000 multiplier');
    assert.equal(byName('Ghost')?.materialType, 'classicGlass');
    assert.equal(byName('Obsidian')?.anisotropy, 0.8, 'shader params survive');
    assert.equal(byName('Feather')?.linearDamping, 3.0);
    assert.equal(marblesInfo.filter((m) => m.premium).length, 16, 'the 16 premium marbles are flagged');
    assert.ok(marblesInfo.filter((m) => m.premium).every((m) => m.unlock === 'premium'));
}

// ── Unlock gating + selection ───────────────────────────────────────────────
function memoryStorage() {
    const store = new Map();
    return { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
}
{
    const premium = marblesInfo.find((m) => m.premium);
    const free = marblesInfo.find((m) => m.unlock === 'default' && m.id !== DEFAULT_MARBLE_ID);
    assert.ok(premium && free);
    // The shipped catalog has no campaign-locked marble yet; exercise the supported policy with a fixture.
    const campaign = { ...free, id: 'campaign_fixture', unlock: 'campaign' };
    assert.ok(isMarbleUnlocked(free, []), 'default marbles are free');
    assert.ok(!isMarbleUnlocked(campaign, []) && isMarbleUnlocked(campaign, [campaign.id]), 'campaign marbles need the unlock');
    assert.ok(!isMarbleUnlocked(premium, []) && isMarbleUnlocked(premium, [premium.id]), 'premium marbles need a grant');
    assert.ok(!isMarbleUnlocked({ ...premium, unlock: 'default' }, []), 'premium is never free, whatever unlock says');

    const storage = memoryStorage();
    const ctx = { catalog: [...marblesInfo, campaign], unlockedIds: [], storage };
    assert.deepEqual(selectMarble(premium.id, ctx), { ok: false, reason: 'locked' }, 'locked premium marble cannot be selected');
    assert.deepEqual(selectMarble(campaign.id, ctx), { ok: false, reason: 'locked' });
    assert.deepEqual(selectMarble('no_such_marble', ctx), { ok: false, reason: 'unknown' });
    assert.equal(storage.getItem(SELECTED_MARBLE_STORAGE_KEY), null, 'refused selections are not persisted');
    assert.equal(getSelectedMarbleId(ctx), DEFAULT_MARBLE_ID);

    assert.deepEqual(selectMarble(free.id, ctx), { ok: true, id: free.id });
    assert.equal(getSelectedMarbleId(ctx), free.id, 'selection persists');

    // A stored id that is (no longer) unlocked falls back to the default.
    storage.setItem(SELECTED_MARBLE_STORAGE_KEY, premium.id);
    assert.equal(getSelectedMarbleId(ctx), DEFAULT_MARBLE_ID);
    assert.equal(getSelectedMarbleId({ ...ctx, unlockedIds: [premium.id] }), premium.id);
}

// ── Spawn roster: player + rivals (≤ 6) ─────────────────────────────────────
{
    const ids = marblesInfo.map((m) => m.id);
    const roster = resolveSpawnRoster({ catalog: marblesInfo, playerId: ids[3], rivals: [ids[5], ids[6], ids[3], 'nope', ids[5]] });
    assert.deepEqual(roster.map((m) => m.id), [ids[3], ids[5], ids[6]], 'player first; unknown and duplicate rivals dropped');
    const many = resolveSpawnRoster({ catalog: marblesInfo, playerId: ids[0], rivals: ids.slice(1, 12) });
    assert.equal(many.length, 1 + MAX_RIVALS);
    assert.equal(resolveSpawnRoster({ catalog: marblesInfo, playerId: 'nope' })[0].id, DEFAULT_MARBLE_ID);

    // MarbleRegistry.createMarbles in a real (headless) Rapier world.
    await initHeadlessRapier();
    for (const rivals of [[], ['super_bouncy', 'void_walker', 'cosmic_nebula']]) {
        const game = new HeadlessGame();
        game.currentLevel = 'test_level';
        game.levelLoader = { getLevel: () => ({ rivals }) };
        const registry = new MarbleRegistry(game);
        registry.createMarbles({ x: 0, y: 2, z: 0 });
        assert.equal(game.marbles.length, 1 + rivals.length, `spawns 1 + ${rivals.length} marbles, not the whole roster`);
        assert.equal(game.world.bodies.len(), 1 + rivals.length);
        assert.equal(game.playerMarble, game.marbles[0]);
        assert.equal(game.playerMarble.id, DEFAULT_MARBLE_ID);
        assert.deepEqual(game.marbles.slice(1).map((m) => m.id), rivals);
        assert.ok(game.marbles.slice(1).every((m) => m.isRival));
    }
}

console.log(`✓ Marble catalog OK (${marblesInfo.length} marbles)`);
