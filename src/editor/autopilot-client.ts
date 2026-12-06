/**
 * Run the editor's winnability check (autopilot-check.ts) in a Web Worker,
 * falling back to the main thread where workers are unavailable.
 */
import type { AutopilotReport } from './autopilot-check.ts';
import type { MapDefinition } from '../types/map.ts';
import type { Vec3 } from '../types/geometry.ts';

/** A check that takes longer than this is abandoned (the worker is terminated). */
export const AUTOPILOT_TIMEOUT_MS = 90_000;

export async function runAutopilotCheck(map: MapDefinition, from: Vec3 | null = null): Promise<AutopilotReport> {
    if (typeof Worker === 'undefined') {
        const { checkMapWinnable } = await import('./autopilot-check.ts');
        return checkMapWinnable(map, { from });
    }
    const worker = new Worker(new URL('./autopilot-worker.ts', import.meta.url), { type: 'module' });
    return new Promise<AutopilotReport>((resolve, reject) => {
        const timer = setTimeout(() => {
            worker.terminate();
            reject(new Error(`the check took longer than ${AUTOPILOT_TIMEOUT_MS / 1000} s`));
        }, AUTOPILOT_TIMEOUT_MS);
        worker.onmessage = (e: MessageEvent<{ report?: AutopilotReport; error?: string }>) => {
            clearTimeout(timer);
            worker.terminate();
            if (e.data.report) resolve(e.data.report);
            else reject(new Error(e.data.error ?? 'autopilot worker failed'));
        };
        worker.onerror = (e) => {
            clearTimeout(timer);
            worker.terminate();
            reject(new Error(e.message || 'autopilot worker crashed'));
        };
        worker.postMessage({ id: 1, map, from });
    });
}
