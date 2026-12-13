/**
 * Author-time collider baking for `model` zones (#489 hero courses, editor
 * GLB import). The editor and `level:lab --bake` call this. The result is
 * written into the zone as `bakedCollider`, and the game, ranked replays and
 * the server verifier only ever *read* it (src/assets/baked-collider.ts).
 *
 * What gets baked, by `collider`:
 *   trimesh     welded trimesh (+ internal-edge fix)              JS weld is enough
 *   convexHull  one hull of the welded points                      JS weld is enough
 *   hulls       V-HACD convex decomposition                        needs mesh_tools
 *   auto        kinematic zone → hulls; static zone → welded trimesh, then
 *               simplified unless it came from an authored collision mesh
 *               (`collisionMesh` / `*_col`). Without mesh_tools a static zone
 *               is baked welded-only and the result says so.
 * The collision source is `collisionMesh`, else `*_col` nodes, else the render
 * mesh (selectCollisionMeshes). Vertices are stored in model space with the
 * zone's scale applied (the body carries pos and rotY), as the shortest
 * decimal that round-trips to the same float32.
 */
import RAPIER from '@dimforge/rapier3d-compat';
import { parseGlbMeshes, mergeMeshes, selectCollisionMeshes } from '../assets/glb-mesh-parser.js';
import {
    bakedColliderDescs, bakedColliderProblems, TRIMESH_FIX_INTERNAL_EDGES, TRIMESH_FIX_INTERNAL_EDGES_TWO_SIDED,
    type BakedCollider,
} from '../assets/baked-collider.ts';
import type { StampZone } from '../types/generated/map-schema.ts';
import type { MeshTools, ConvexDecomposeOptions } from './mesh-tools.ts';
import { weldJs } from './weld.ts';

export type BakeableZone = Pick<StampZone, 'model' | 'collider' | 'collisionMesh' | 'scale' | 'kinematic' | 'bakedCollider'>;

export interface BakeOptions {
    /** Weld distance in metres, after scale. Default 1e-4. */
    weldEpsilon?: number;
    /** meshoptimizer relative error for `auto` static simplification. Default 5e-4. */
    simplifyError?: number;
    hulls?: ConvexDecomposeOptions;
}

export interface BakeResult {
    bake: BakedCollider;
    /** Human-readable notes (fallbacks taken, sizes before / after). */
    notes: string[];
}

export class MeshToolsUnavailableError extends Error {
    constructor(what: string) {
        super(`mesh tools unavailable (public/wasm/mesh_tools.wasm not built): ${what} needs V-HACD`);
        this.name = 'MeshToolsUnavailableError';
    }
}

export const DEFAULT_HULL_OPTIONS: Required<Pick<ConvexDecomposeOptions, 'maxHulls' | 'resolution' | 'maxVertsPerHull'>> = {
    maxHulls: 16, resolution: 100000, maxVertsPerHull: 32,
};

// ── Hashing and number formatting ────────────────────────────────────────────

/** FNV-1a 64 of `bytes` as 16 hex digits (two 32-bit halves, no BigInt). */
export function fnv1a64(bytes: Uint8Array): string {
    let hi = 0xcbf29ce4;
    let lo = 0x84222325;
    for (let i = 0; i < bytes.length; i++) {
        lo = (lo ^ (bytes[i] as number)) >>> 0;
        // h *= 0x100000001b3  ≡  h * 0x1b3 + (h << 40)   (mod 2^64)
        const a = lo * 0x1b3;
        const carry = Math.floor(a / 4294967296);
        hi = (Math.imul(hi, 0x1b3) + (lo << 8) + carry) >>> 0;
        lo = a >>> 0;
    }
    return hi.toString(16).padStart(8, '0') + lo.toString(16).padStart(8, '0');
}

/** The shortest decimal that parses back to the same float32 (JSON stays small and exact). */
export function float32Json(x: number): number {
    const f = Math.fround(x);
    if (f === 0) return 0;
    for (let p = 1; p <= 9; p++) {
        const n = Number(f.toPrecision(p));
        if (Math.fround(n) === f) return n;
    }
    return f;
}

const toJsonFloats = (a: ArrayLike<number>): number[] => Array.from(a, float32Json);

// ── Staleness ────────────────────────────────────────────────────────────────

/** The `source` fields a bake of this zone must carry to be current. */
function expectedSource(zone: BakeableZone): { scale: number; collider: NonNullable<BakedCollider['source']['collider']>; collisionMesh?: string; kinematic?: boolean } {
    const collider = zone.collider && zone.collider !== 'none' ? zone.collider : 'trimesh';
    return {
        scale: zone.scale ?? 1,
        collider,
        ...(zone.collisionMesh ? { collisionMesh: zone.collisionMesh } : {}),
        ...(zone.kinematic ? { kinematic: true } : {}),
    };
}

/**
 * Why the zone's bake is missing or stale for the GLB `glbHash`, or null
 * when it is current. A zone with `collider: "none"` needs no bake.
 */
export function bakeStaleReason(zone: BakeableZone, glbHash: string): string | null {
    if (zone.collider === 'none') return null;
    const bake = zone.bakedCollider;
    if (!bake) return 'no bakedCollider';
    const want = expectedSource(zone);
    const src = bake.source;
    if (src.glbHash !== glbHash) return 'the GLB changed';
    if (src.scale !== want.scale) return `scale changed (${src.scale} → ${want.scale})`;
    if (src.collider !== want.collider) return `collider changed (${src.collider} → ${want.collider})`;
    if ((src.collisionMesh ?? '') !== (want.collisionMesh ?? '')) return 'collisionMesh changed';
    if (!!src.kinematic !== !!want.kinematic) return 'kinematic changed';
    const problems = bakedColliderProblems(bake);
    return problems.length ? problems.join('; ') : null;
}

/** Zones whose `collider` needs a bake to behave as authored (hulls / auto). */
export function colliderNeedsBake(zone: BakeableZone): boolean {
    return zone.collider === 'hulls' || zone.collider === 'auto';
}

// ── Trimesh orientation → edge-fix flags ─────────────────────────────────────

/**
 * Pick the Rapier trimesh flags for a welded mesh, fixing its winding when
 * that makes the cheaper flag safe.
 *
 * FIX_INTERNAL_EDGES (one-sided) is the fastest option. In
 * scripts/bench-model-colliders.mjs it is faster than the raw render-mesh
 * trimesh, but it trusts the winding: a contact from behind a face is
 * dropped. So it is used only for a closed, orientable mesh (every edge
 * shared by exactly two triangles). Exported art is often wound
 * inconsistently, so the winding is first made consistent across each
 * connected component (walking from triangle to neighbour), then any
 * component with negative signed volume (inside out) is flipped. Open,
 * non-manifold or non-orientable meshes keep their winding and get
 * FIX_INTERNAL_EDGES_TWO_SIDED, which keeps back-face contacts.
 */
export function chooseTrimeshFlags(positions: Float32Array, indices: Uint32Array): { indices: Uint32Array; flags: number; note: string } {
    const triCount = indices.length / 3;
    const vertexCount = positions.length / 3;
    const twoSided = (why: string) => ({ indices, flags: TRIMESH_FIX_INTERNAL_EDGES_TWO_SIDED, note: `${why}: two-sided edge fix` });
    const corner = (t: number, c: number) => indices[t * 3 + c] as number;

    // Undirected edge → the triangles using it, with the direction each uses it in.
    const edges = new Map<number, Array<{ tri: number; dir: 1 | -1 }>>();
    for (let t = 0; t < triCount; t++) {
        for (let e = 0; e < 3; e++) {
            const a = corner(t, e);
            const b = corner(t, (e + 1) % 3);
            const k = Math.min(a, b) * vertexCount + Math.max(a, b);
            const list = edges.get(k) ?? [];
            list.push({ tri: t, dir: a < b ? 1 : -1 });
            edges.set(k, list);
        }
    }
    const neighbours: Array<Array<{ tri: number; flip: boolean }>> = Array.from({ length: triCount }, () => []);
    for (const list of edges.values()) {
        if (list.length !== 2) return twoSided('open or non-manifold mesh');
        const [p, q] = list as [{ tri: number; dir: 1 | -1 }, { tri: number; dir: 1 | -1 }];
        // Consistent winding uses a shared edge in opposite directions: same native direction ⇒ one must flip.
        neighbours[p.tri]?.push({ tri: q.tri, flip: p.dir === q.dir });
        neighbours[q.tri]?.push({ tri: p.tri, flip: p.dir === q.dir });
    }

    // Walk each component, giving every triangle an orientation (+1 keep, -1 flip).
    const orient = new Int8Array(triCount);
    const component = new Int32Array(triCount).fill(-1);
    let components = 0;
    for (let seed = 0; seed < triCount; seed++) {
        if (orient[seed]) continue;
        orient[seed] = 1;
        component[seed] = components;
        const stack = [seed];
        while (stack.length) {
            const t = stack.pop() as number;
            for (const n of neighbours[t] ?? []) {
                const want = (n.flip ? -orient[t]! : orient[t]!) as 1 | -1;
                if (!orient[n.tri]) {
                    orient[n.tri] = want;
                    component[n.tri] = components;
                    stack.push(n.tri);
                } else if (orient[n.tri] !== want) {
                    return twoSided('non-orientable mesh');
                }
            }
        }
        components++;
    }

    const out = Uint32Array.from(indices);
    for (let t = 0; t < triCount; t++) {
        if (orient[t] === -1) {
            out[t * 3 + 1] = corner(t, 2);
            out[t * 3 + 2] = corner(t, 1);
        }
    }
    // Signed volume per component (divergence theorem): negative ⇒ inside out.
    const volume = new Float64Array(components);
    for (let t = 0; t < triCount; t++) {
        const p = (c: number, axis: number) => positions[(out[t * 3 + c] as number) * 3 + axis] as number;
        const v = p(0, 0) * (p(1, 1) * p(2, 2) - p(1, 2) * p(2, 1))
            - p(0, 1) * (p(1, 0) * p(2, 2) - p(1, 2) * p(2, 0))
            + p(0, 2) * (p(1, 0) * p(2, 1) - p(1, 1) * p(2, 0));
        volume[component[t] as number]! += v / 6;
    }
    if (volume.some((v) => !(Math.abs(v) > 0))) return twoSided('zero-volume component');
    let rewound = 0;
    for (let t = 0; t < triCount; t++) {
        if ((volume[component[t] as number] as number) < 0) {
            const tmp = out[t * 3 + 1] as number;
            out[t * 3 + 1] = out[t * 3 + 2] as number;
            out[t * 3 + 2] = tmp;
        }
        if ((out[t * 3 + 1] as number) !== corner(t, 1)) rewound++;
    }
    return {
        indices: out,
        flags: TRIMESH_FIX_INTERNAL_EDGES,
        note: `closed mesh, ${components} component${components === 1 ? '' : 's'}`
            + `${rewound ? `, ${rewound} of ${triCount} triangles re-wound outward` : ', wound outward'}: one-sided edge fix`,
    };
}

// ── Bake ─────────────────────────────────────────────────────────────────────

function scaled(positions: Float32Array, scale: number): Float32Array {
    if (scale === 1) return positions;
    const out = new Float32Array(positions.length);
    for (let i = 0; i < positions.length; i++) out[i] = (positions[i] as number) * scale;
    return out;
}

let rapierReady: Promise<void> | null = null;

/** Build the bake's colliders in a scratch world: Rapier must accept every shape. */
async function assertRapierAccepts(bake: BakedCollider): Promise<number> {
    rapierReady ??= RAPIER.init();
    await rapierReady;
    const problems = bakedColliderProblems(bake);
    if (problems.length) throw new Error(`bake produced an invalid collider: ${problems.join('; ')}`);
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    try {
        const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
        const descs = bakedColliderDescs(bake);
        if (!descs.length) throw new Error('bake produced no collider Rapier can build');
        for (const d of descs) world.createCollider(d, body);
        return descs.length;
    } finally {
        world.free();
    }
}

/**
 * Bake `zone`'s collider from its GLB bytes. `tools` is the loaded WASM
 * (`loadMeshTools()`), or null to bake with the JS weld only. Throws
 * MeshToolsUnavailableError when the zone needs V-HACD and `tools` is null.
 * Returns null for `collider: "none"`.
 */
export async function bakeModelCollider(
    glb: ArrayBuffer | Uint8Array,
    zone: BakeableZone,
    tools: MeshTools | null,
    options: BakeOptions = {},
): Promise<BakeResult | null> {
    if (zone.collider === 'none') return null;
    const bytes = glb instanceof Uint8Array ? glb : new Uint8Array(glb);
    // A fresh copy: `bytes` may be a view into a larger buffer (Node's Buffer pool),
    // and Buffer#slice would still share it.
    const buffer = Uint8Array.prototype.slice.call(bytes).buffer as ArrayBuffer;
    const source = expectedSource(zone);
    const weldEpsilon = options.weldEpsilon ?? 1e-4;
    const simplifyError = options.simplifyError ?? 5e-4;
    const notes: string[] = [];

    const parsed = parseGlbMeshes(buffer);
    const selection = selectCollisionMeshes(parsed, zone.collisionMesh);
    const merged = mergeMeshes(selection.meshes);
    const positions = scaled(merged.positions, source.scale);
    const inputTris = merged.indices.length / 3;

    const weld = tools ? tools.weld : weldJs;
    const welded = weld(positions, merged.indices, weldEpsilon);
    notes.push(`collision source: ${selection.authored ? 'authored ' : ''}${selection.names.join(', ') || 'render mesh'}`);
    notes.push(`weld: ${positions.length / 3} → ${welded.positions.length / 3} vertices, ${inputTris} → ${welded.indices.length / 3} triangles`);

    const params: Record<string, number> = { weldEpsilon };
    let mode: 'trimesh' | 'hulls' | 'singleHull';
    if (source.collider === 'convexHull') mode = 'singleHull';
    else if (source.collider === 'hulls') mode = 'hulls';
    else if (source.collider === 'auto') mode = source.kinematic ? 'hulls' : 'trimesh';
    else mode = 'trimesh';

    let bake: BakedCollider;
    const sourceBlock = (tool: string): BakedCollider['source'] => ({
        glbHash: fnv1a64(bytes),
        ...source,
        nodes: selection.names,
        tool,
        params,
    });

    if (mode === 'hulls') {
        if (!tools) throw new MeshToolsUnavailableError(`collider "${source.collider}"${source.kinematic ? ' (kinematic)' : ''}`);
        const hullOptions = { ...DEFAULT_HULL_OPTIONS, ...options.hulls };
        Object.assign(params, hullOptions);
        const hulls = tools.convexDecompose(welded.positions, welded.indices, hullOptions);
        if (!hulls.length) throw new Error('V-HACD returned no hulls');
        notes.push(`V-HACD: ${hulls.length} hull(s), ${hulls.reduce((n, h) => n + h.positions.length / 3, 0)} vertices`);
        bake = {
            version: 1, kind: 'hulls', source: sourceBlock(tools.version),
            hulls: hulls.map((h) => ({ vertices: toJsonFloats(h.positions) })),
        };
    } else if (mode === 'singleHull') {
        bake = {
            version: 1, kind: 'hulls', source: sourceBlock(tools ? tools.version : 'js-weld'),
            hulls: [{ vertices: toJsonFloats(welded.positions) }],
        };
    } else {
        // Consistent winding first: meshoptimizer reads mixed-winding seams as
        // borders and, with the border locked, would not simplify across them.
        let mesh = { positions: welded.positions, indices: chooseTrimeshFlags(welded.positions, welded.indices).indices };
        let tool = tools ? tools.version : 'js-weld';
        if (source.collider === 'auto' && !selection.authored) {
            if (tools) {
                const s = tools.simplify(mesh.positions, mesh.indices, simplifyError, true);
                params.simplifyError = simplifyError;
                notes.push(`simplify: ${mesh.indices.length / 3} → ${s.indices.length / 3} triangles (error ${s.error.toExponential(2)})`);
                if (s.indices.length > 0) mesh = s;
            } else {
                tool = 'js-weld';
                notes.push('mesh tools unavailable: baked welded-only (not simplified)');
            }
        }
        const oriented = chooseTrimeshFlags(mesh.positions, mesh.indices);
        notes.push(oriented.note);
        bake = {
            version: 1, kind: 'trimesh', source: sourceBlock(tool),
            trimesh: {
                vertices: toJsonFloats(mesh.positions),
                indices: Array.from(oriented.indices),
                flags: oriented.flags,
            },
        };
    }

    const colliders = await assertRapierAccepts(bake);
    notes.push(`${colliders} Rapier collider(s)`);
    return { bake, notes };
}
