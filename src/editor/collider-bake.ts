/**
 * Editor side of author-time collider baking: before a playtest, a
 * winnability check or a publish, every `model` zone whose `bakedCollider`
 * is missing or stale is (re)baked from its GLB (src/mesh-tools/bake.ts).
 * The playtest, the autopilot (headless) and the server verifier then all
 * collide with the same baked geometry.
 *
 * mesh_tools (WASM) is loaded lazily, and only when some zone needs a bake.
 * Without it, `trimesh`, `convexHull` and static `auto` zones still bake
 * (with the JS weld). `hulls` and kinematic `auto` zones can't, so the report
 * lists them as blocked and the editor says "mesh tools unavailable".
 */
import { isPrimitiveZone } from '../levels/map-normalize.js';
import { resolveAssetModelPath } from '../assets/model-paths.js';
import type { EditorMap } from './map-document.ts';
import type { BakeableZone } from '../mesh-tools/bake.ts';

export interface ColliderBakeReport {
    /** Zones (re)baked in this pass. */
    baked: number;
    /** Zones whose bake was already current. */
    current: number;
    /** Zones that need V-HACD while the mesh tools are unavailable. */
    blocked: string[];
    /** Other failures (fetch, parse, bake). */
    failed: string[];
    /** null when no zone needed the tools. */
    toolsAvailable: boolean | null;
}

export type FetchModelBytes = (ref: string) => Promise<Uint8Array>;

async function fetchModelBytes(ref: string): Promise<Uint8Array> {
    const url = resolveAssetModelPath(ref);
    if (!url) throw new Error('no model path');
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
}

/** Bake every model zone of `map` in place. Never throws: problems are in the report. */
export async function bakeMapColliders(map: EditorMap, fetchBytes: FetchModelBytes = fetchModelBytes): Promise<ColliderBakeReport> {
    const report: ColliderBakeReport = { baked: 0, current: 0, blocked: [], failed: [], toolsAvailable: null };
    const zones = (map.zones || [])
        .map((zone, index) => ({ zone, index }))
        .filter(({ zone }) => !isPrimitiveZone(zone) && zone.type === 'model' && typeof zone.model === 'string' && zone.collider !== 'none');
    if (!zones.length) return report;

    const bakeModule = await import('../mesh-tools/bake.ts');
    let tools: import('../mesh-tools/mesh-tools.ts').MeshTools | null | undefined;
    for (const { zone: z, index } of zones) {
        // Narrowed to stamp zones by the filter above.
        const zone = z as BakeableZone & { model: string };
        const label = `zone ${index + 1} (${zone.model.startsWith('data:') ? 'imported GLB' : zone.model})`;
        let bytes: Uint8Array;
        try {
            bytes = await fetchBytes(zone.model);
        } catch (err) {
            report.failed.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
            continue;
        }
        if (!bakeModule.bakeStaleReason(zone, bakeModule.fnv1a64(bytes))) {
            report.current++;
            continue;
        }
        if (tools === undefined) {
            tools = await (await import('../mesh-tools/mesh-tools.ts')).loadMeshTools();
            report.toolsAvailable = !!tools;
        }
        try {
            const res = await bakeModule.bakeModelCollider(bytes, zone, tools);
            if (res) {
                zone.bakedCollider = res.bake;
                report.baked++;
            }
        } catch (err) {
            if (err instanceof bakeModule.MeshToolsUnavailableError) {
                delete zone.bakedCollider; // a stale bake must not survive
                report.blocked.push(`${label}: collider "${zone.collider}"`);
            } else {
                report.failed.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
    }
    return report;
}

/** One status line for the editor, or null when there is nothing to say. */
export function describeBakeReport(report: ColliderBakeReport): { text: string; error: boolean } | null {
    if (report.blocked.length) {
        return {
            text: `Mesh tools unavailable (public/wasm/mesh_tools.wasm not built): can't bake ${report.blocked.join(', ')}. `
                + 'Use collider "trimesh" or build the WASM (npm run build:wasm).',
            error: true,
        };
    }
    if (report.failed.length) return { text: `Collider bake failed: ${report.failed.join('; ')}`, error: true };
    if (report.baked) {
        const how = report.toolsAvailable === false ? ' (mesh tools unavailable: welded only, not simplified)' : '';
        return { text: `Baked ${report.baked} model collider${report.baked === 1 ? '' : 's'}${how}`, error: report.toolsAvailable === false };
    }
    return null;
}
