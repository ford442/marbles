/**
 * Pure-JS vertex weld: the fallback for mesh_tools' `weld` when the WASM
 * module isn't built. It is a step-by-step mirror of `weldMesh` in
 * wasm/mesh_tools.cpp (the algorithm is documented there). Both compare
 * float32 inputs in double precision with the same operation order, so they
 * produce identical output: tests/test_mesh_tools_parity.js (part of
 * `npm run test:wasm:parity`) checks that bit for bit.
 */

export interface WeldResult {
    positions: Float32Array;
    indices: Uint32Array;
    /** remap[inputVertex] = output vertex */
    remap: Uint32Array;
}

const UNUSED = 0xffffffff;

/** Same checks as validateMesh in mesh_tools.cpp; returns the problem or null. */
export function meshProblem(positions: ArrayLike<number>, indices: ArrayLike<number>): string | null {
    if (positions.length % 3 !== 0) return 'positions length must be a multiple of 3';
    if (indices.length % 3 !== 0) return 'indices length must be a multiple of 3';
    const vertexCount = positions.length / 3;
    for (let i = 0; i < indices.length; i++) {
        if ((indices[i] ?? 0) >= vertexCount) return 'index out of range';
    }
    return null;
}

/** `c + 0` folds -0 into +0, matching the C++ cell keys. */
function cellKey(x: number, y: number, z: number): string {
    return `${x + 0},${y + 0},${z + 0}`;
}

export function weldJs(positionsIn: ArrayLike<number>, indicesIn: ArrayLike<number>, epsilon: number): WeldResult {
    // Same float32 quantisation as the WASM entry (convertJSArrayToNumberVector<float>).
    const positions = positionsIn instanceof Float32Array ? positionsIn : Float32Array.from(positionsIn);
    const indices = indicesIn instanceof Uint32Array ? indicesIn : Uint32Array.from(indicesIn);
    const problem = meshProblem(positions, indices);
    if (problem) throw new Error(`weld: ${problem}`);
    if (Number.isNaN(epsilon)) throw new Error('weld: epsilon must be a number');

    const vertexCount = positions.length / 3;
    const remap = new Uint32Array(vertexCount);
    const out: number[] = [];
    const exact = !(epsilon > 0);
    const eps2 = exact ? 0 : epsilon * epsilon;
    const reach = exact ? 0 : 1;
    const grid = new Map<string, number[]>();

    for (let i = 0; i < vertexCount; i++) {
        const x = positions[i * 3] as number;
        const y = positions[i * 3 + 1] as number;
        const z = positions[i * 3 + 2] as number;
        const next = out.length / 3;

        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
            remap[i] = next;
            out.push(x, y, z);
            continue;
        }

        const cx = exact ? x : Math.floor(x / epsilon);
        const cy = exact ? y : Math.floor(y / epsilon);
        const cz = exact ? z : Math.floor(z / epsilon);

        let best = UNUSED;
        for (let dx = -reach; dx <= reach; dx++) {
            for (let dy = -reach; dy <= reach; dy++) {
                for (let dz = -reach; dz <= reach; dz++) {
                    const list = grid.get(cellKey(cx + dx, cy + dy, cz + dz));
                    if (!list) continue;
                    for (const k of list) {
                        if (k >= best) break; // lists are ascending
                        const ddx = x - (out[k * 3] as number);
                        const ddy = y - (out[k * 3 + 1] as number);
                        const ddz = z - (out[k * 3 + 2] as number);
                        const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
                        if (d2 <= eps2) best = k;
                    }
                }
            }
        }

        if (best !== UNUSED) {
            remap[i] = best;
            continue;
        }
        remap[i] = next;
        out.push(x, y, z);
        const key = cellKey(cx, cy, cz);
        const list = grid.get(key);
        if (list) list.push(next);
        else grid.set(key, [next]);
    }

    const tris: number[] = [];
    for (let t = 0; t + 2 < indices.length; t += 3) {
        const a = remap[indices[t] as number] as number;
        const b = remap[indices[t + 1] as number] as number;
        const c = remap[indices[t + 2] as number] as number;
        if (a === b || b === c || a === c) continue;
        tris.push(a, b, c);
    }
    return { positions: new Float32Array(out), indices: new Uint32Array(tris), remap };
}
