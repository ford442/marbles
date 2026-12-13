import { defineConfig } from 'vite';
import { visualizer } from 'rollup-plugin-visualizer';
import fs from 'node:fs';
import path from 'node:path';
import wasm from 'vite-plugin-wasm';

function copyDirSync(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function walkFilesSync(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFilesSync(full, base, out);
    } else {
      out.push(path.relative(base, full).split(path.sep).join('/'));
    }
  }
  return out;
}

// Extensions the service worker should pre-cache on install so the game (WASM
// physics/renderer, track/marble models, materials, skyboxes, level/asset
// definitions) works fully offline after a single visit.
const PRECACHE_EXTENSIONS = new Set([
  '.wasm', '.glb', '.gltf', '.filmat', '.filament', '.mat',
  '.ktx', '.ktx2', '.js', '.css', '.json',
]);
const PRECACHE_ALWAYS = new Set(['index.html', 'manifest.webmanifest', 'icon.svg']);
// Author-time only (the editor's collider bake loads it on demand): players
// never need it, so the service worker doesn't download it on install.
const PRECACHE_SKIP = new Set(['wasm/mesh_tools.js', 'wasm/mesh_tools.wasm']);

function copyAssetsPlugin() {
  return {
    name: 'copy-game-assets',
    closeBundle() {
      const srcDir = path.resolve('assets');
      const distDir = path.resolve('dist');
      const distAssetsDir = path.resolve('dist/assets');
      if (fs.existsSync(srcDir)) {
        copyDirSync(srcDir, distAssetsDir);
        const manifestSrc = path.join(srcDir, 'manifest.json');
        const manifestDist = path.resolve('dist/manifest.json');
        if (fs.existsSync(manifestSrc)) {
          fs.copyFileSync(manifestSrc, manifestDist);
        }
      }

      if (!fs.existsSync(distDir)) return;
      const base = process.env.VITE_BASE_PATH || '/marbles/';
      const normalizedBase = base.endsWith('/') ? base : `${base}/`;

      const relFiles = walkFilesSync(distDir).filter((rel) => (
        PRECACHE_ALWAYS.has(rel) || (PRECACHE_EXTENSIONS.has(path.extname(rel)) && !PRECACHE_SKIP.has(rel))
      ));
      const urls = [...new Set(relFiles.map((rel) => `${normalizedBase}${rel}`))].sort();
      fs.writeFileSync(
        path.join(distDir, 'precache-manifest.json'),
        JSON.stringify(urls, null, 2)
      );
      console.log(`[precache] Wrote ${urls.length} entries to dist/precache-manifest.json`);
    }
  };
}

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

export default defineConfig({
  base: process.env.VITE_BASE_PATH || '/marbles/',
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
    copyAssetsPlugin(),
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
});
