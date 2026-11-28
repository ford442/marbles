// Boots ?renderer=webgpu with the 500-marble stress harness and checks the
// RenderBackend fallback contract (docs/RENDER_BACKENDS.md):
//   - Filament boots, on WebGPU or else WebGL2 with a recorded fallback reason;
//   - a level loads with the ballast marbles and renders without page errors;
//   - telemetry (renderBackendInfo, perf metrics, culler stats) is populated.
// Prints the frame-time summary; the 60 fps bar is judged on real hardware.
//
//   npm run dev   (in another shell)
//   npm run test:e2e:render-backend
const { chromium } = require('playwright');

const BASE_URL = process.env.BASE_URL || 'http://localhost:5173/';
const LEVEL_ID = process.env.LEVEL_ID || 'tutorial';
const STRESS = process.env.STRESS_MARBLES || '500';
const SAMPLE_MS = Number(process.env.SAMPLE_MS || 6000);
const TIMEOUT_MS = 60000;

function check(cond, message) {
  if (!cond) throw new Error(message);
  console.log(`  ok  ${message}`);
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    args: ['--enable-unsafe-webgpu'],
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
  });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  try {
    const url = new URL(BASE_URL);
    url.searchParams.set('renderer', 'webgpu');
    url.searchParams.set('stressMarbles', STRESS);
    url.searchParams.set('gpuCull', '1');
    url.searchParams.set('perf', '1');
    console.log(`Navigating to ${url}...`);
    await page.goto(url.toString());
    await page.waitForFunction(
      () => typeof window.game !== 'undefined' && window.__FILAMENT_FULLY_READY__ === true,
      { timeout: TIMEOUT_MS }
    );

    const info = await page.evaluate(() => window.renderBackendInfo);
    console.log('renderBackendInfo:', JSON.stringify(info));
    check(info && info.requested === 'filament-webgpu', '?renderer=webgpu is recorded as the request');
    check(['filament-webgpu', 'filament-webgl2'].includes(info.active), `active backend is Filament (${info.active})`);
    if (info.active === 'filament-webgl2') {
      check(info.fallbackReason.length > 0, `WebGL2 fallback records why: "${info.fallbackReason}"`);
    }
    check(await page.evaluate(() => window.rendererType === 'filament'), 'Filament renderer, not the simple debug view');

    await page.evaluate((id) => new Promise((resolve, reject) => {
      window.game.hideLevelSelection(() => {
        window.game.loadLevel(id, { startAtMs: Date.now() }).then(resolve, reject);
      });
    }), LEVEL_ID);
    await page.waitForFunction(
      (id) => window.game.currentLevel === id && window.game.marbles.length > 0,
      LEVEL_ID,
      { timeout: TIMEOUT_MS }
    );
    const marbles = await page.evaluate(() => window.game.marbles.length);
    check(marbles >= Number(STRESS) + 1, `${marbles} marbles spawned (player + rivals + ${STRESS} ballast)`);

    await page.evaluate(() => window.game.perfMonitor?.resetLevel?.(window.game.currentLevel));
    await page.waitForTimeout(SAMPLE_MS);

    const result = await page.evaluate(() => ({
      summary: window.game.perfMonitor?.getSummary?.(),
      metrics: window.game.perfMonitor?.collectMetrics?.(),
      cull: window.gpuMarbleCullStats,
      governor: window.game.autoQualityGovernor?.getStatus?.(),
    }));
    const m = result.metrics || {};
    check(m.renderApi === info.api, `perf metrics carry the render API (${m.renderApi})`);
    check(typeof m.gpuAdapter === 'string', `perf metrics carry the adapter (${m.gpuAdapter})`);
    check(result.governor && result.governor.renderBackend === info.active, 'quality governor knows the backend');
    if (Number(STRESS) > 0) {
      check(result.cull && result.cull.passes > 0, `GpuMarbleCuller ran ${result.cull?.passes} passes on ${result.cull?.backend}`);
    }

    const s = result.summary || {};
    console.log(`frames=${s.frames} avgFps=${s.avgFps} p95FrameMs=${s.p95FrameMs} below55=${s.below55Pct}% ` +
      `autoQuality=${s.autoQualityStep}/${s.autoQualityState} hidden=${result.cull?.hidden}/${result.cull?.candidates}`);
    check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join(' | ')}` : ''}`);
    console.log('render-backend e2e passed');
  } catch (err) {
    console.error('render-backend e2e FAILED:', err.message);
    if (errors.length) console.error('page errors:', errors);
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
})();
