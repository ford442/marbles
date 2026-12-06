/**
 * Web Worker entry for the editor's winnability check (autopilot-check.ts):
 * building and stepping a level takes long enough to stall the editor, so it
 * runs here. One request per message: `{ id, map, from? }` → `{ id, report }`
 * or `{ id, error }`.
 */
import type { AutopilotOptions } from './autopilot-check.ts';
import type { MapDefinition } from '../types/map.ts';

interface CheckRequest {
    id: number;
    map: MapDefinition;
    from?: AutopilotOptions['from'];
}

const scope = self as unknown as {
    onmessage: ((e: MessageEvent<CheckRequest>) => void) | null;
    postMessage(msg: unknown): void;
};

scope.onmessage = (e) => {
    const { id, map, from } = e.data;
    import('./autopilot-check.ts').then(({ checkMapWinnable }) =>
        checkMapWinnable(map, { from: from ?? null }),
    ).then(
        (report) => scope.postMessage({ id, report }),
        (err: unknown) => scope.postMessage({ id, error: err instanceof Error ? err.message : String(err) }),
    );
};
