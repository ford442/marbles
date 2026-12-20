// Build-time half of the PWA tiering (the service worker is sw/sw.js, injected
// by vite-plugin-pwa). In a production build this plugin:
//   1. content-hashes every runtime asset under assets/ (maps, marbles, sounds,
//      environments, tracks, ...) so they can be cached as immutable. The
//      logical → hashed table is also compiled into the entry as
//      __ASSET_HASHES__ (see src/assets/asset-hash.ts);
//   2. classifies the build into shell / chapter packs / editor (tiers.mjs) and
//      writes dist/packs.json (precached: the SW and the settings UI read it)
//      and dist/precache-report.json (what CI budgets);
//   3. writes dist/version.json (the live commit) and injects preload hints
//      plus the real-byte boot progress tracker into index.html.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { classify, totalBytes } from './tiers.mjs';
import { CAMPAIGN_CHAPTERS } from '../../src/levels/campaign.js';

const HASH_LEN = 8;
const SKIP_ASSET = /\.md$/i;

/** @param {string} dir @param {string} [base] @param {string[]} [out] */
export function walkFiles(dir, base = dir, out = []) {
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkFiles(full, base, out);
        else out.push(path.relative(base, full).split(path.sep).join('/'));
    }
    return out.sort();
}

/** `maps/a.json` + `1234abcd` → `maps/a.1234abcd.json` */
export function hashedName(rel, hash) {
    const ext = path.posix.extname(rel);
    return `${rel.slice(0, rel.length - ext.length)}.${hash}${ext}`;
}

/** Logical path (relative to assets/) → 8 hex chars of sha256 over the content. */
export function computeAssetHashes(assetsDir) {
    /** @type {Record<string, string>} */
    const table = {};
    for (const rel of walkFiles(assetsDir)) {
        if (SKIP_ASSET.test(rel)) continue;
        table[rel] = crypto.createHash('sha256').update(fs.readFileSync(path.join(assetsDir, rel))).digest('hex').slice(0, HASH_LEN);
    }
    return table;
}

export function resolveCommit() {
    // MARBLES_COMMIT: the deploy workflow builds the commit CI approved, which is not GITHUB_SHA for workflow_run events.
    if (process.env.MARBLES_COMMIT) return process.env.MARBLES_COMMIT;
    if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
    try {
        return execSync('git rev-parse HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    } catch {
        return 'unknown';
    }
}

/** @param {unknown} value @param {string[]} out */
function collectModelRefs(value, out) {
    if (typeof value === 'string') {
        if (/\.(?:glb|gltf)$/i.test(value)) out.push(value);
    } else if (Array.isArray(value)) {
        for (const v of value) collectModelRefs(v, out);
    } else if (value && typeof value === 'object') {
        for (const v of Object.values(value)) collectModelRefs(v, out);
    }
}

/**
 * @param {{ assetsDir: string, hashes: Record<string, string>, base: string, commit: string }} cfg
 * @returns {import('vite').Plugin}
 */
export function marblesPwaPlugin({ assetsDir, hashes, base, commit }) {
    const bootScript = fs.readFileSync(new URL('./boot-progress.inline.js', import.meta.url), 'utf8');
    const normalizedBase = base.endsWith('/') ? base : `${base}/`;
    /** @type {string} */
    let outDir = 'dist';
    /** @type {string} */
    let publicDir = 'public';
    /** @type {Record<string, { imports?: string[], dynamicImports?: string[], facadeModuleId?: string | null }>} */
    let graph = {};
    let entry = '';

    const hashed = (/** @type {string} */ logical) => (hashes[logical] ? hashedName(logical, hashes[logical]) : undefined);

    function mapInfos() {
        const manifest = JSON.parse(fs.readFileSync(path.join(assetsDir, 'manifest.json'), 'utf8'));
        /** @type {Record<string, { file: string, environment?: string, models: string[] }>} */
        const maps = {};
        for (const [id, meta] of Object.entries(manifest.maps ?? {})) {
            const rel = String(/** @type {{ file: string }} */ (meta).file).replace(/^assets\//, '');
            const h = hashed(rel);
            if (!h) continue;
            const json = JSON.parse(fs.readFileSync(path.join(assetsDir, rel), 'utf8'));
            const models = [];
            collectModelRefs(json, models);
            maps[id] = { file: `assets/${h}`, environment: typeof json.environment === 'string' ? json.environment : undefined, models };
        }
        return maps;
    }

    /** @param {Array<{ path: string, size: number }>} files */
    function run(files) {
        return classify({
            files,
            graph,
            entry,
            chapters: CAMPAIGN_CHAPTERS,
            maps: mapInfos(),
            hashed,
        });
    }

    return {
        name: 'marbles-pwa',
        apply: 'build',

        configResolved(config) {
            outDir = path.resolve(config.root, config.build.outDir);
            publicDir = config.publicDir || 'public';
        },

        buildStart() {
            for (const [rel, hash] of Object.entries(hashes)) {
                this.emitFile({
                    type: 'asset',
                    fileName: `assets/${hashedName(rel, hash)}`,
                    source: fs.readFileSync(path.join(assetsDir, rel)),
                });
            }
        },

        generateBundle(_options, bundle) {
            graph = {};
            for (const [file, item] of Object.entries(bundle)) {
                if (item.type !== 'chunk') continue;
                graph[file] = { imports: item.imports, dynamicImports: item.dynamicImports, facadeModuleId: item.facadeModuleId };
                if (item.isEntry) entry = file;
            }
        },

        transformIndexHtml: {
            order: 'post',
            handler(html, ctx) {
                if (!ctx.bundle) return html;
                // The bundle already holds every emitted file; add what Vite copies from public/.
                /** @type {Map<string, number>} */
                const sizes = new Map();
                for (const [file, item] of Object.entries(ctx.bundle)) {
                    sizes.set(file, item.type === 'chunk' ? Buffer.byteLength(item.code) : Buffer.byteLength(/** @type {Uint8Array | string} */ (item.source)));
                }
                for (const rel of walkFiles(path.resolve(publicDir))) sizes.set(rel, fs.statSync(path.join(path.resolve(publicDir), rel)).size);
                sizes.set('index.html', Buffer.byteLength(html));
                // The chunk graph is only filled by generateBundle of this plugin, which Vite's HTML
                // plugin may run first: rebuild it from the bundle.
                const g = {};
                let e = '';
                for (const [file, item] of Object.entries(ctx.bundle)) {
                    if (item.type !== 'chunk') continue;
                    g[file] = { imports: item.imports, dynamicImports: item.dynamicImports, facadeModuleId: item.facadeModuleId };
                    if (item.isEntry) e = file;
                }
                graph = g;
                entry = e;
                const tiers = run([...sizes].map(([p, size]) => ({ path: p, size })));
                const bootFiles = Object.fromEntries(tiers.boot.map((f) => [f.path, f.size]));
                const manifestRel = `assets/${hashed('manifest.json')}`;
                return {
                    html,
                    tags: [
                        {
                            tag: 'script',
                            injectTo: 'head-prepend',
                            children: `window.__BOOT__=${JSON.stringify({ total: totalBytes(tiers.boot), files: bootFiles })};\n${bootScript}`,
                        },
                        { tag: 'link', injectTo: 'head', attrs: { rel: 'preload', as: 'fetch', href: './filament.wasm', crossorigin: '' } },
                        { tag: 'link', injectTo: 'head', attrs: { rel: 'preload', as: 'fetch', href: `./${manifestRel}`, crossorigin: '' } },
                    ],
                };
            },
        },

        // Runs before vite-plugin-pwa's closeBundle, which globs dist/ for the precache.
        writeBundle() {
            const files = walkFiles(outDir)
                .filter((p) => !['packs.json', 'version.json', 'precache-report.json', 'precache-tiers.json', 'sw.js'].includes(p))
                .map((p) => ({ path: p, size: fs.statSync(path.join(outDir, p)).size }));
            const tiers = run(files);

            const urlOf = (/** @type {{ path: string, size: number }} */ f) => ({ url: f.path, size: f.size });
            const packs = {
                version: commit,
                common: { files: tiers.common.map(urlOf), bytes: totalBytes(tiers.common) },
                packs: tiers.packs.map((p) => ({ id: p.id, name: p.name, bytes: p.bytes, files: p.files.map(urlOf) })),
                // Every URL this build can serve: the SW drops cached assets that are not listed.
                all: files.map((f) => f.path),
            };
            fs.writeFileSync(path.join(outDir, 'packs.json'), JSON.stringify(packs));
            fs.writeFileSync(path.join(outDir, 'version.json'), JSON.stringify({
                commit,
                shortCommit: commit.slice(0, 7),
                builtAt: new Date().toISOString(),
                base: normalizedBase,
            }, null, 2));
            fs.writeFileSync(path.join(outDir, 'precache-tiers.json'), JSON.stringify({
                shell: tiers.shell.map((f) => f.path),
                editor: tiers.editor.map((f) => f.path),
                common: tiers.common.map((f) => f.path),
                packs: tiers.packs.map((p) => ({ id: p.id, files: p.files.map((f) => f.path) })),
                unassigned: tiers.unassigned.map((f) => f.path),
                uncached: tiers.uncached.map((f) => f.path),
            }));
            console.log(
                `[pwa] shell ${(totalBytes(tiers.shell) / 1e6).toFixed(2)} MB (${tiers.shell.length} files), ` +
                `${tiers.packs.length} chapter packs, common ${(totalBytes(tiers.common) / 1e6).toFixed(2)} MB, ` +
                `editor ${(totalBytes(tiers.editor) / 1e6).toFixed(2)} MB not precached`,
            );
        },
    };
}

/**
 * Precache filter for vite-plugin-pwa: only the shell tier survives. The
 * report written here is what scripts/check-precache-budget.mjs checks.
 * @param {string} outDir
 */
export function shellManifestTransform(outDir) {
    return (/** @type {Array<{ url: string, size: number, revision: string | null }>} */ entries) => {
        const tiers = JSON.parse(fs.readFileSync(path.join(outDir, 'precache-tiers.json'), 'utf8'));
        const shell = new Set([...tiers.shell, 'packs.json']);
        const manifest = entries.filter((e) => shell.has(e.url));
        const report = {
            files: manifest.map((e) => ({ url: e.url, size: e.size })),
            bytes: manifest.reduce((n, e) => n + e.size, 0),
            count: manifest.length,
            jsBytes: manifest.filter((e) => e.url.endsWith('.js')).reduce((n, e) => n + e.size, 0),
            packs: tiers.packs.map((/** @type {{ id: string, files: string[] }} */ p) => p.id),
        };
        fs.writeFileSync(path.join(outDir, 'precache-report.json'), JSON.stringify(report, null, 2));
        return { manifest, warnings: [] };
    };
}
