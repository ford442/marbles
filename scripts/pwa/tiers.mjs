// Pure tier classification for the PWA build (no fs, no Vite): given the files
// of a production build it decides what the service worker precaches (the
// shell), what a player can download per campaign chapter (level packs), and
// what is never pushed to players (the editor). Unit-tested by
// tests/test_pwa_tiers.js; used by scripts/pwa/vite-plugin-marbles-pwa.mjs.
//
// All paths are relative to dist/ with forward slashes.

/** Files that exist in the build but are never precached nor in a pack. */
const NEVER_CACHED = [
    /^\.vite\//,
    /(^|\/)bundle-stats\./,
    /\.map$/,
    /\.md$/,
    /^screenshots\//,
    /^precache-report\.json$/,
    /^precache-tiers\.json$/,
    /^\.htaccess$/,
    /^_headers$/,
    /^version\.json$/, // must always reflect the live deploy: never cached
    // matc inputs: only the compiled .filmat/.filament are loaded at runtime.
    /^[^/]+\.mat$/,
    /^sw\.js$/,
    /^workbox-[^/]+\.js$/,
];

/** Author-time tooling players never need (the editor, its workers, schemas, mesh tools). */
const EDITOR_FILES = [
    /^wasm\/mesh_tools\./,
    /^assets\/schemas\//,
    /^assets\/autopilot-(?:worker|check)-[^/]+\.js$/,
];

/** Worker bundles are separate Rollup builds, so they are absent from the main chunk graph. */
const SHELL_WORKER_FILES = [
    /^assets\/physics-worker-[^/]+\.js$/,
    /^assets\/worker-sim-[^/]+\.js$/,
    /^assets\/rapier-worker-[^/]+\.js$/,
];

/** Fetched while the loading screen is up (the document itself is already there): drives the real-byte progress bar. */
const BOOT_FILES = [
    /^filament\.(?:js|wasm)$/,
    /^baked_color\.filmat$/,
    /^wasm\/marble_physics\.(?:js|wasm)$/,
    /^assets\/rapier_wasm3d_bg-[^/]+\.wasm$/,
    /^assets\/manifest\.[0-9a-f]{8}\.json$/,
    /^assets\/(?:marbles|sounds|audio)\//,
];

/** Root files the shell always carries (index.html is added by the plugin's HTML step). */
const SHELL_ROOT = [
    /^index\.html$/,
    /^manifest\.webmanifest$/,
    /^icon\.svg$/,
    /^filament\.(?:js|wasm)$/,
    /^baked_color\.filmat$/,
    /^wasm\/marble_physics\./,
    /^packs\.json$/,
];

/** Runtime assets every game boot reads (registry, marbles, sounds), plus the default environment. */
const SHELL_ASSET_FILES = [
    /^assets\/manifest\.[0-9a-f]{8}\.json$/,
    /^assets\/(?:marbles|sounds|audio)\//,
    /^assets\/environments\/default\./,
    /^assets\/rapier_wasm3d_bg-[^/]+\.wasm$/,
    /^assets\/[^/]+\.css$/,
];

/** @param {RegExp[]} list @param {string} p */
const any = (list, p) => list.some((re) => re.test(p));

/**
 * Chunks reachable from the entry without crossing into the editor.
 * @param {Record<string, { imports?: string[], dynamicImports?: string[], facadeModuleId?: string | null }>} graph
 * @param {string} entry
 * @param {RegExp} editorRoot  facade modules that start the editor subtree
 * @returns {{ staticSet: Set<string>, gameSet: Set<string> }}
 */
export function reachableChunks(graph, entry, editorRoot) {
    const staticSet = new Set();
    const stack = [entry];
    while (stack.length) {
        const f = /** @type {string} */ (stack.pop());
        if (staticSet.has(f) || !graph[f]) continue;
        staticSet.add(f);
        for (const dep of graph[f]?.imports ?? []) stack.push(dep);
    }
    const gameSet = new Set();
    const queue = [entry];
    while (queue.length) {
        const f = /** @type {string} */ (queue.pop());
        if (gameSet.has(f) || !graph[f]) continue;
        const facade = graph[f]?.facadeModuleId ?? '';
        if (f !== entry && facade && editorRoot.test(facade.split('\\').join('/'))) continue;
        gameSet.add(f);
        for (const dep of [...(graph[f]?.imports ?? []), ...(graph[f]?.dynamicImports ?? [])]) queue.push(dep);
    }
    return { staticSet, gameSet };
}

/**
 * @typedef {{ path: string, size: number }} BuildFile
 * @typedef {{ id: string, name: string, levels: string[] }} ChapterInput
 * @typedef {{ environment?: string, models?: string[], file: string }} MapInfo   `file` = hashed dist path of the map JSON
 * @typedef {{ id: string, name: string, files: BuildFile[], bytes: number }} Pack
 * @typedef {{
 *   shell: BuildFile[], boot: BuildFile[], editor: BuildFile[], common: BuildFile[],
 *   packs: Pack[], uncached: BuildFile[], unassigned: BuildFile[],
 * }} Tiers
 */

/**
 * @param {{
 *   files: BuildFile[],
 *   graph: Record<string, { imports?: string[], dynamicImports?: string[], facadeModuleId?: string | null }>,
 *   entry: string,
 *   chapters: ChapterInput[],
 *   maps: Record<string, MapInfo>,
 *   hashed: (logical: string) => string | undefined,
 * }} input
 * @returns {Tiers}
 */
export function classify({ files, graph, entry, chapters, maps, hashed }) {
    const byPath = new Map(files.map((f) => [f.path, f]));
    const { staticSet, gameSet } = reachableChunks(graph, entry, /\/src\/(?:editor|mesh-tools)\//);

    /** @type {Tiers} */
    const out = { shell: [], boot: [], editor: [], common: [], packs: [], uncached: [], unassigned: [] };
    const claimed = new Set();
    const claim = (/** @type {BuildFile} */ f, /** @type {BuildFile[]} */ list) => {
        list.push(f);
        claimed.add(f.path);
    };

    // Level-specific files → the chapter pack that needs them.
    /** @type {Map<string, Set<string>>} */
    const packOwned = new Map();
    for (const chapter of chapters) {
        const owned = new Set();
        for (const levelId of chapter.levels) {
            const map = maps[levelId];
            if (!map) continue;
            owned.add(map.file);
            if (map.environment) {
                for (const suffix of ['ibl', 'skybox']) {
                    const h = hashed(`environments/${map.environment}.${suffix}.ktx`);
                    if (h) owned.add(`assets/${h}`);
                }
            }
            for (const model of map.models ?? []) {
                const h = hashed(model.replace(/^\.?\/?(assets\/)?/, ''));
                if (h) owned.add(`assets/${h}`);
            }
        }
        packOwned.set(chapter.id, owned);
    }

    for (const file of files) {
        const p = file.path;
        if (any(NEVER_CACHED, p)) { claim(file, out.uncached); continue; }
        if (any(EDITOR_FILES, p)) { claim(file, out.editor); continue; }
        if (any(SHELL_ROOT, p) || any(SHELL_WORKER_FILES, p) || any(SHELL_ASSET_FILES, p)) { claim(file, out.shell); continue; }
        if (p.endsWith('.js') && p.startsWith('assets/')) {
            if (staticSet.has(p)) claim(file, out.shell);
            else if (gameSet.has(p)) claim(file, out.common);
            // Not in the main chunk graph: a chunk of the editor's autopilot worker build
            // (it re-splits the factory zones) or a chunk only the editor imports.
            else claim(file, out.editor);
            continue;
        }
    }

    // Level content: owned by every chapter that lists it. A file shared by
    // several chapters (an environment) is downloaded once because packs write
    // into one cache keyed by URL; each pack still lists it so it is complete.
    const owners = new Map();
    for (const [chapterId, owned] of packOwned) {
        for (const p of owned) {
            if (!owners.has(p)) owners.set(p, []);
            owners.get(p).push(chapterId);
        }
    }
    for (const chapter of chapters) {
        const owned = packOwned.get(chapter.id) ?? new Set();
        const packFiles = [...owned].map((p) => byPath.get(p)).filter((f) => !!f);
        const sorted = /** @type {BuildFile[]} */ (packFiles).sort((a, b) => a.path.localeCompare(b.path));
        out.packs.push({
            id: chapter.id,
            name: chapter.name,
            files: sorted,
            bytes: sorted.reduce((n, f) => n + f.size, 0),
        });
        for (const f of sorted) claimed.add(f.path);
    }

    for (const f of files) if (!claimed.has(f.path)) out.unassigned.push(f);

    for (const f of out.shell) if (any(BOOT_FILES, f.path) || staticSet.has(f.path)) out.boot.push(f);
    for (const list of [out.shell, out.boot, out.editor, out.common, out.uncached, out.unassigned]) {
        list.sort((a, b) => a.path.localeCompare(b.path));
    }
    return out;
}

/** @param {BuildFile[]} list */
export const totalBytes = (list) => list.reduce((n, f) => n + f.size, 0);
