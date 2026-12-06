// @ts-check
import { mapToRuntimeLevel } from './map-normalize.js';

/** @typedef {import('../types/map.ts').MapDefinition} MapDefinition */
/** @typedef {import('../types/map.ts').RuntimeLevel} RuntimeLevel */
/** @typedef {{ getAllMaps(): MapDefinition[], convertMapToLevel(map: MapDefinition): RuntimeLevel }} MapCatalogRegistry */

/** @type {Record<string, RuntimeLevel>} */
export let LEVELS = {};

/** Maps loaded exclusively from JSON (manifest-driven). */
export const JSON_LEVEL_IDS = new Set();

/**
 * The authored definition behind each JSON / editor / workshop level, by
 * level id. Ranked runs hash it (src/game/ranked/map-hash.ts) so the server
 * can tell which version of the map a run was played on.
 * @type {Map<string, MapDefinition>}
 */
export const MAP_DEFINITIONS = new Map();

/** @returns {boolean} */
export function isDevLevelsEnabled() {
  if (typeof window === 'undefined') return false;
  const params = new URLSearchParams(window.location.search);
  return params.has('devLevels') || params.get('dev') === '1';
}

/**
 * Build the runtime level catalog from AssetRegistry maps. Dev-only code
 * levels are added separately by `loadDevLevels()` so their zone code stays
 * out of the main chunk.
 * @param {MapCatalogRegistry} registry
 * @returns {Record<string, RuntimeLevel>}
 */
export function initLevelCatalog(registry) {
  LEVELS = {};
  JSON_LEVEL_IDS.clear();
  MAP_DEFINITIONS.clear();

  for (const mapDef of registry.getAllMaps()) {
    LEVELS[mapDef.id] = registry.convertMapToLevel(mapDef);
    JSON_LEVEL_IDS.add(mapDef.id);
    MAP_DEFINITIONS.set(mapDef.id, mapDef);
  }

  return LEVELS;
}

/**
 * Merge `DEV_LEVELS` (src/levels.ts) into the catalog when `?devLevels=1`.
 * A dynamic import, so normal play never downloads the dev level table or
 * the zone modules it references.
 * @param {{ force?: boolean }} [options] force: load regardless of the URL (tests, harness)
 * @returns {Promise<string[]>} ids that were added
 */
export async function loadDevLevels({ force = false } = {}) {
  if (!force && !isDevLevelsEnabled()) return [];
  const { DEV_LEVELS } = await import('../levels.ts');
  /** @type {string[]} */
  const added = [];
  for (const [id, level] of Object.entries(DEV_LEVELS)) {
    if (!LEVELS[id]) {
      LEVELS[id] = /** @type {RuntimeLevel} */ ({ ...level, source: 'code' });
      added.push(id);
    }
  }
  return added;
}

/**
 * @param {string} levelId
 * @returns {RuntimeLevel | undefined}
 */
export function getLevel(levelId) {
  return LEVELS[levelId];
}

/** @returns {string[]} */
export function getOrderedLevelIds() {
  return Object.keys(LEVELS);
}

/**
 * Register a runtime-only level (editor playtest, imported drafts, workshop
 * maps opened by link). `levelId` defaults to the map's own id; workshop maps
 * register as `workshop:<id>` so they never shadow a shipped level.
 * @param {MapDefinition} mapDef
 * @param {string} [levelId]
 * @returns {string}
 */
export function registerCustomLevel(mapDef, levelId = mapDef.id) {
  LEVELS[levelId] = mapToRuntimeLevel(mapDef, 'editor');
  MAP_DEFINITIONS.set(levelId, mapDef);
  return levelId;
}

/**
 * @param {string} levelId
 * @returns {MapDefinition | undefined}
 */
export function getMapDefinition(levelId) {
  return MAP_DEFINITIONS.get(levelId);
}
