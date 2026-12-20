import { defineConfig } from 'vite';
import { visualizer } from 'rollup-plugin-visualizer';
import path from 'node:path';
import wasm from 'vite-plugin-wasm';
import { VitePWA } from 'vite-plugin-pwa';
import { marblesPwaPlugin, computeAssetHashes, resolveCommit, shellManifestTransform } from './scripts/pwa/vite-plugin-marbles-pwa.mjs';

// Emit the built entry/CSS URLs in index.html relative to the document so the
// page survives being served from a different prefix or run through a deploy
// step that relativizes leading-slash paths (which would double the base).
// Runtime code still uses the absolute `base` via import.meta.env.BASE_URL.
function relativeHtmlAssetsPlugin() {
  return {
    name: 'relative-html-assets',
    apply: 'build',
    enforce: 'post',
    transformIndexHtml(html) {
      const base = process.env.VITE_BASE_PATH || '/marbles/';
      if (!base.startsWith('/')) return html;
      const normalizedBase = base.endsWith('/') ? base : `${base}/`;
      return html.split(`"${normalizedBase}`).join('"./');
    }
  };
}

const CROSS_ORIGIN_ISOLATION_HEADERS = {
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

const BASE = process.env.VITE_BASE_PATH || '/marbles/';
const ASSETS_DIR = path.resolve('assets');
const OUT_DIR = path.resolve('dist');

export default defineConfig(({ command }) => {
const isBuild = command === 'build';
// Production: every file under assets/ is emitted under a content-hashed name
// (immutable cache) and src/assets/asset-hash.ts maps logical → hashed paths.
// Dev serves assets/ unhashed, so the table is empty there.
const assetHashes = isBuild ? computeAssetHashes(ASSETS_DIR) : {};
const commit = isBuild ? resolveCommit() : 'dev';
return {
  base: BASE,
  define: {
    __ASSET_HASHES__: JSON.stringify(assetHashes),
    __BUILD_COMMIT__: JSON.stringify(commit),
  },
  // Module workers: the editor's autopilot check builds levels, which loads
  // factory zones through dynamic import() (needs code-splitting, not iife).
  worker: {
    format: 'es',
    plugins: () => [wasm()],
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('/node_modules/@dimforge/rapier3d/')) return 'rapier-worker';
          return undefined;
        },
      },
    },
  },
  resolve: {
    alias: [
      { find: /^@dimforge\/rapier3d-compat$/, replacement: path.resolve('src/game/rapier-browser.js') },
    ],
  },
  server: {
    headers: CROSS_ORIGIN_ISOLATION_HEADERS,
  },
  preview: {
    // Vite mirrors server.headers by default, but we set it explicitly so
    // the isolation policy is obvious and survives config refactors.
    headers: CROSS_ORIGIN_ISOLATION_HEADERS,
  },
  optimizeDeps: {
    exclude: ['@dimforge/rapier3d-compat', '@dimforge/rapier3d']
  },
assetsInclude: ['**/*.wasm', '**/*.filmat', '**/*.glb', '**/*.gltf', '**/*.wgsl'],
  plugins: [
    wasm(),
    ...(isBuild ? [
      marblesPwaPlugin({ assetsDir: ASSETS_DIR, hashes: assetHashes, base: BASE, commit }),
      // Workbox injectManifest: sw/sw.js gets the revisioned shell precache
      // (tiers in scripts/pwa/tiers.mjs). Registration lives in src/pwa/register-sw.ts.
      VitePWA({
        strategies: 'injectManifest',
        srcDir: 'sw',
        filename: 'sw.js',
        injectRegister: false,
        manifest: false,
        registerType: 'prompt',
        devOptions: { enabled: false },
        injectManifest: {
          globPatterns: ['**/*'],
          globIgnores: ['**/*.map', 'sw.js'],
          maximumFileSizeToCacheInBytes: 16 * 1024 * 1024,
          // Hashed names already identify the content: no ?__WB_REVISION__ and no revision.
          dontCacheBustURLsMatching: /^assets\//,
          manifestTransforms: [shellManifestTransform(OUT_DIR)],
        },
      }),
    ] : []),
    relativeHtmlAssetsPlugin(),
    // BUNDLE_STATS=1 npx vite build → dist/bundle-stats.json (module → chunk map)
    // consumed by scripts/check-bundle-budget.mjs; BUNDLE_STATS=html for a treemap.
    ...(process.env.BUNDLE_STATS ? [visualizer({
      filename: process.env.BUNDLE_STATS === 'html' ? 'dist/bundle-stats.html' : 'dist/bundle-stats.json',
      template: process.env.BUNDLE_STATS === 'html' ? 'treemap' : 'raw-data',
      gzipSize: true,
    })] : []),
  ],
  build: {
    target: ['chrome107', 'edge107', 'firefox104', 'safari16'],
    rollupOptions: {
      // marble_physics.js is loaded dynamically by src/wasm-bridge.js when the
      // WASM binary is present; it must remain a static asset rather than a bundle.
      external: [/\/wasm\/marble_physics\.js$/],
      output: {
        // Keep Rapier's browser glue separate from the entry chunk.
        manualChunks(id) {
          if (id.includes('/node_modules/@dimforge/rapier3d/') || id.endsWith('/src/game/rapier-browser.js')) return 'rapier-browser';
          return undefined;
        },
      },
    }
  }
};
});
