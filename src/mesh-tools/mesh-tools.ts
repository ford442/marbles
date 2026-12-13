/**
 * Lazy loader for the author-time mesh tools (wasm/mesh_tools.cpp →
 * public/wasm/mesh_tools.{js,wasm}: meshoptimizer + V-HACD).
 *
 * Only the map editor and `level:lab` import this module, always through a
 * dynamic `import()`, so neither it nor the WASM is part of the runtime entry
 * bundle (`npm run check:bundle`). The game, ranked replays and the server
 * verifier never run these tools. They read the colliders baked into the
 * map (`bakedCollider`, see src/assets/baked-collider.ts).
 *
 * When the WASM isn't built, `loadMeshTools()` resolves to `null` and callers
 * show "mesh tools unavailable". Only `weld` has a pure-JS fallback
 * (`getWeld()`), because simplification and convex decomposition are too
 * large to duplicate.
 */
import { weldJs, type WeldResult } from './weld.ts';

export interface SimplifyResult {
    positions: Float32Array;
    indices: Uint32Array;
    /** Relative error reached (meshoptimizer's metric: fraction of the mesh extent). */
    error: number;
}

export interface ConvexHullMesh {
    positions: Float32Array;
    indices: Uint32Array;
}

export interface ConvexDecomposeOptions {
    /** Upper bound on hulls (V-HACD m_maxConvexHulls). Default 16. */
    maxHulls?: number;
    /** Voxel count (V-HACD m_resolution). Default 100 000. */
    resolution?: number;
    /** Vertices per hull (V-HACD m_maxNumVerticesPerCH). Default 32. */
    maxVertsPerHull?: number;
    minVolumePercentError?: number;
    maxRecursionDepth?: number;
}

export interface RenderOptimizeResult {
    positions: Float32Array;
    indices: Uint32Array;
    /** remap[old] = new vertex, or 0xFFFFFFFF when the vertex is unused. */
    remap: Uint32Array;
}

/** The checked API: every function throws on invalid input instead of returning `{ error }`. */
export interface MeshTools {
    readonly backend: 'wasm';
    readonly version: string;
    weld(positions: Float32Array, indices: Uint32Array, epsilon: number): WeldResult;
    simplify(positions: Float32Array, indices: Uint32Array, targetError: number, lockBorder?: boolean): SimplifyResult;
    convexDecompose(positions: Float32Array, indices: Uint32Array, options?: ConvexDecomposeOptions): ConvexHullMesh[];
    optimizeForRender(positions: Float32Array, indices: Uint32Array, overdrawThreshold?: number): RenderOptimizeResult;
}

type ErrorOr<T> = T & { error?: string | number };

/** The raw Embind surface of MeshToolsModule. */
interface MeshToolsWasmModule {
    weld(positions: Float32Array, indices: Uint32Array, epsilon: number): ErrorOr<WeldResult>;
    simplify(positions: Float32Array, indices: Uint32Array, targetError: number, lockBorder: boolean): ErrorOr<SimplifyResult>;
    convexDecompose(positions: Float32Array, indices: Uint32Array, options: ConvexDecomposeOptions): ErrorOr<{ hulls: ConvexHullMesh[] }>;
    optimizeForRender(positions: Float32Array, indices: Uint32Array, overdrawThreshold: number): ErrorOr<RenderOptimizeResult>;
    version(): string;
}

type MeshToolsFactory = (opts?: { wasmBinary?: Uint8Array; locateFile?: (p: string) => string }) => Promise<MeshToolsWasmModule>;

export interface LoadMeshToolsOptions {
    /** Node only: directory holding mesh_tools.{js,wasm} (default: <repo>/public/wasm). */
    wasmDir?: string;
}

function checked<T extends object>(name: string, result: ErrorOr<T>): T {
    if (typeof result.error === 'string') throw new Error(`mesh_tools.${name}: ${result.error}`);
    return result;
}

function wrap(raw: MeshToolsWasmModule): MeshTools {
    return {
        backend: 'wasm',
        version: raw.version(),
        weld: (p, i, eps) => checked('weld', raw.weld(p, i, eps)),
        simplify: (p, i, err, lockBorder = false) => checked('simplify', raw.simplify(p, i, err, lockBorder)),
        convexDecompose: (p, i, options = {}) => checked('convexDecompose', raw.convexDecompose(p, i, options)).hulls,
        optimizeForRender: (p, i, threshold = 1.05) => checked('optimizeForRender', raw.optimizeForRender(p, i, threshold)),
    };
}

/** The Node built-ins the Node path uses, typed by hand (the repo has no @types/node). */
interface NodeFs {
    existsSync(path: string): boolean;
    readFileSync(path: string): Uint8Array;
}
interface NodeUrl {
    fileURLToPath(url: URL): string;
    pathToFileURL(path: string): URL;
}

const nodeProcess = (globalThis as { process?: { versions?: { node?: string } } }).process;
const isNode = !!nodeProcess?.versions?.node && typeof window === 'undefined';

async function loadInNode(wasmDir?: string): Promise<MeshToolsWasmModule | null> {
    // Module names in variables keep Vite from trying to bundle Node built-ins.
    const fsName = 'node:fs';
    const urlName = 'node:url';
    const fs = await import(/* @vite-ignore */ fsName) as NodeFs;
    const url = await import(/* @vite-ignore */ urlName) as NodeUrl;
    const dir = (wasmDir ?? url.fileURLToPath(new URL('../../public/wasm/', import.meta.url))).replace(/\/$/, '');
    const jsPath = `${dir}/mesh_tools.js`;
    const wasmPath = `${dir}/mesh_tools.wasm`;
    if (!fs.existsSync(jsPath) || !fs.existsSync(wasmPath)) return null;
    const mod = await import(/* @vite-ignore */ url.pathToFileURL(jsPath).href) as { default: MeshToolsFactory };
    return mod.default({ wasmBinary: new Uint8Array(fs.readFileSync(wasmPath)) });
}

async function loadInBrowser(): Promise<MeshToolsWasmModule | null> {
    const base = import.meta.env?.BASE_URL || '/';
    const dir = `${base.endsWith('/') ? base : `${base}/`}wasm/`;
    const origin = globalThis.location?.href || 'http://localhost/';
    const jsUrl = new URL(`${dir}mesh_tools.js`, origin).href;
    const head = await fetch(jsUrl, { method: 'HEAD' }).catch(() => null);
    if (!head?.ok || (head.headers.get('content-type') || '').includes('text/html')) return null;
    const mod = await import(/* @vite-ignore */ jsUrl) as { default: MeshToolsFactory };
    return mod.default({ locateFile: (p: string) => new URL(`${dir}${p}`, origin).href });
}

let loading: Promise<MeshTools | null> | null = null;

/**
 * Load the WASM mesh tools once. Resolves to `null` (never rejects) when the
 * module isn't built or fails to instantiate.
 */
export function loadMeshTools(options: LoadMeshToolsOptions = {}): Promise<MeshTools | null> {
    loading ??= (async () => {
        try {
            const raw = isNode ? await loadInNode(options.wasmDir) : await loadInBrowser();
            return raw ? wrap(raw) : null;
        } catch (err) {
            console.warn('[mesh-tools] unavailable:', err instanceof Error ? err.message : err);
            return null;
        }
    })();
    return loading;
}

/** Test hook: forget the cached module. */
export function resetMeshToolsForTests(): void {
    loading = null;
}

export type WeldFn = (positions: Float32Array, indices: Uint32Array, epsilon: number) => WeldResult;

/** `weld` from the WASM tools when they load, else the identical pure-JS weld. */
export async function getWeld(options: LoadMeshToolsOptions = {}): Promise<{ weld: WeldFn; backend: 'wasm' | 'js' }> {
    const tools = await loadMeshTools(options);
    return tools ? { weld: tools.weld, backend: 'wasm' } : { weld: weldJs, backend: 'js' };
}

export { weldJs };
export type { WeldResult };
