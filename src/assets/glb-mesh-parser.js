// @ts-check
/**
 * Minimal GLB 2.0 parser for collision mesh extraction.
 * Used alongside Filament gltfio for rendering (same buffer, dual purpose).
 */

const GLB_MAGIC = 0x46546c67;

/**
 * One triangle primitive, in scene space: its node's world transform (TRS or
 * matrix, parents included) is already applied, and a mirroring transform
 * has its winding flipped back. `nodeName` is the glTF node that instances
 * it (absent when the file has no node hierarchy).
 * @typedef {{ positions: Float32Array, indices: Uint32Array, name?: string, nodeName?: string }} ParsedMesh
 */

/**
 * The parts of the glTF JSON chunk this parser reads (untrusted file input:
 * every field is optional and checked where it is dereferenced).
 * @typedef {{ bufferView?: number, byteOffset?: number, componentType?: number, type?: string, count?: number }} GltfAccessor
 * @typedef {{ byteOffset?: number, byteStride?: number }} GltfBufferView
 * @typedef {{ mode?: number, indices?: number, attributes?: { POSITION?: number } }} GltfPrimitive
 * @typedef {{ name?: string, primitives?: GltfPrimitive[] }} GltfMesh
 * @typedef {{ name?: string, mesh?: number, children?: number[], matrix?: number[],
 *   translation?: number[], rotation?: number[], scale?: number[] }} GltfNode
 * @typedef {{ nodes?: number[] }} GltfScene
 * @typedef {{ meshes?: GltfMesh[], accessors?: GltfAccessor[], bufferViews?: GltfBufferView[],
 *   nodes?: GltfNode[], scenes?: GltfScene[], scene?: number }} GltfJson
 */

/** @typedef {Float32ArrayConstructor | Uint32ArrayConstructor} AccessorArrayType */

/**
 * @param {ArrayBuffer} buffer
 * @returns {ParsedMesh[]}
 */
export function parseGlbMeshes(buffer) {
    const view = new DataView(buffer);
    if (view.byteLength < 12) throw new Error('GLB too small');
    if (view.getUint32(0, true) !== GLB_MAGIC) throw new Error('Not a GLB file');

    let offset = 12;
    /** @type {GltfJson | null} */
    let json = null;
    /** @type {Uint8Array | null} */
    let bin = null;

    while (offset + 8 <= view.byteLength) {
        const chunkLength = view.getUint32(offset, true);
        const chunkType = view.getUint32(offset + 4, true);
        offset += 8;
        const chunkData = new Uint8Array(buffer, offset, chunkLength);
        offset += chunkLength;

        if (chunkType === 0x4e4f534a) {
            json = /** @type {GltfJson} */ (JSON.parse(new TextDecoder().decode(chunkData)));
        } else if (chunkType === 0x004e4942) {
            bin = chunkData;
        }
    }

    if (!json || !bin) throw new Error('GLB missing JSON or BIN chunk');

    /** @type {ParsedMesh[]} */
    const meshes = [];
    const gltfMeshes = json.meshes || [];
    /** @param {number} meshIndex @param {Float64Array | null} world @param {string | undefined} nodeName */
    const emitMesh = (meshIndex, world, nodeName) => {
        const mesh = gltfMeshes[meshIndex];
        if (!mesh) return;
        for (const primitive of mesh.primitives || []) {
            if (primitive.mode !== undefined && primitive.mode !== 4) continue;
            const raw = /** @type {Float32Array | null} */ (
                readAccessor(json, bin, primitive.attributes?.POSITION, Float32Array)
            );
            // A primitive without POSITION is skipped (previously this threw on
            // positions.length when it also had no indices).
            if (!raw) continue;
            let indices = primitive.indices !== undefined
                ? /** @type {Uint32Array | null} */ (readAccessor(json, bin, primitive.indices, Uint32Array))
                : generateSequentialIndices(raw.length / 3);
            if (!indices || raw.length < 9) continue;
            let positions = raw;
            if (world) {
                positions = applyMatrix(raw, world);
                if (determinant3(world) < 0) indices = flipWinding(indices);
            }
            /** @type {ParsedMesh} */
            const parsed = { name: mesh.name || `mesh_${meshIndex}`, positions, indices };
            if (nodeName !== undefined) parsed.nodeName = nodeName;
            meshes.push(parsed);
        }
    };

    const nodes = json.nodes || [];
    if (nodes.length) {
        // Walk the default scene (or every root when there is no scene list).
        const scene = json.scenes?.[json.scene ?? 0];
        const roots = scene?.nodes ?? rootNodes(nodes);
        /** @type {Set<number>} */
        const visiting = new Set();
        /** @param {number} index @param {Float64Array | null} parent */
        const visit = (index, parent) => {
            const node = nodes[index];
            if (!node || visiting.has(index)) return; // malformed: a cycle
            visiting.add(index);
            const local = nodeMatrix(node);
            const world = local ? (parent ? multiply(parent, local) : local) : parent;
            if (node.mesh !== undefined) emitMesh(node.mesh, world, node.name ?? `node_${index}`);
            for (const child of node.children || []) visit(child, world);
            visiting.delete(index);
        };
        for (const root of roots) visit(root, null);
    } else {
        for (let meshIndex = 0; meshIndex < gltfMeshes.length; meshIndex++) emitMesh(meshIndex, null, undefined);
    }

    if (meshes.length === 0) throw new Error('GLB contains no triangle meshes');
    return meshes;
}

/** @param {GltfNode[]} nodes @returns {number[]} nodes nobody lists as a child */
function rootNodes(nodes) {
    const isChild = new Set(nodes.flatMap((n) => n.children || []));
    return nodes.map((_, i) => i).filter((i) => !isChild.has(i));
}

/**
 * The node's local transform as a column-major 4x4, or null for identity.
 * @param {GltfNode} node
 * @returns {Float64Array | null}
 */
export function nodeMatrix(node) {
    if (Array.isArray(node.matrix) && node.matrix.length === 16) {
        const m = Float64Array.from(node.matrix);
        return isIdentity(m) ? null : m;
    }
    const [tx, ty, tz] = node.translation ?? [0, 0, 0];
    const [qx, qy, qz, qw] = node.rotation ?? [0, 0, 0, 1];
    const [sx, sy, sz] = node.scale ?? [1, 1, 1];
    const x = qx ?? 0; const y = qy ?? 0; const z = qz ?? 0; const w = qw ?? 1;
    const m = new Float64Array([
        (1 - 2 * (y * y + z * z)) * (sx ?? 1), 2 * (x * y + z * w) * (sx ?? 1), 2 * (x * z - y * w) * (sx ?? 1), 0,
        2 * (x * y - z * w) * (sy ?? 1), (1 - 2 * (x * x + z * z)) * (sy ?? 1), 2 * (y * z + x * w) * (sy ?? 1), 0,
        2 * (x * z + y * w) * (sz ?? 1), 2 * (y * z - x * w) * (sz ?? 1), (1 - 2 * (x * x + y * y)) * (sz ?? 1), 0,
        tx ?? 0, ty ?? 0, tz ?? 0, 1,
    ]);
    return isIdentity(m) ? null : m;
}

/** @param {Float64Array} m */
function isIdentity(m) {
    for (let i = 0; i < 16; i++) if (m[i] !== (i % 5 === 0 ? 1 : 0)) return false;
    return true;
}

/** Column-major a * b. @param {Float64Array} a @param {Float64Array} b */
function multiply(a, b) {
    const out = new Float64Array(16);
    for (let c = 0; c < 4; c++) {
        for (let r = 0; r < 4; r++) {
            let v = 0;
            for (let k = 0; k < 4; k++) v += (a[k * 4 + r] ?? 0) * (b[c * 4 + k] ?? 0);
            out[c * 4 + r] = v;
        }
    }
    return out;
}

/** @param {Float64Array} m */
function determinant3(m) {
    const a = m[0] ?? 0; const b = m[4] ?? 0; const c = m[8] ?? 0;
    const d = m[1] ?? 0; const e = m[5] ?? 0; const f = m[9] ?? 0;
    const g = m[2] ?? 0; const h = m[6] ?? 0; const i = m[10] ?? 0;
    return a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
}

/** @param {Float32Array} positions @param {Float64Array} m */
function applyMatrix(positions, m) {
    const out = new Float32Array(positions.length);
    for (let i = 0; i < positions.length; i += 3) {
        const x = positions[i] ?? 0; const y = positions[i + 1] ?? 0; const z = positions[i + 2] ?? 0;
        out[i] = (m[0] ?? 0) * x + (m[4] ?? 0) * y + (m[8] ?? 0) * z + (m[12] ?? 0);
        out[i + 1] = (m[1] ?? 0) * x + (m[5] ?? 0) * y + (m[9] ?? 0) * z + (m[13] ?? 0);
        out[i + 2] = (m[2] ?? 0) * x + (m[6] ?? 0) * y + (m[10] ?? 0) * z + (m[14] ?? 0);
    }
    return out;
}

/** @param {Uint32Array} indices */
function flipWinding(indices) {
    const out = new Uint32Array(indices.length);
    for (let t = 0; t + 2 < indices.length; t += 3) {
        out[t] = indices[t] ?? 0;
        out[t + 1] = indices[t + 2] ?? 0;
        out[t + 2] = indices[t + 1] ?? 0;
    }
    return out;
}

/**
 * @param {GltfJson} json
 * @param {Uint8Array} bin
 * @param {number | undefined} accessorIndex
 * @param {AccessorArrayType} ArrayType
 * @returns {Float32Array | Uint32Array | null}
 */
function readAccessor(json, bin, accessorIndex, ArrayType) {
    if (accessorIndex === undefined) return null;
    const accessor = json.accessors?.[accessorIndex];
    if (!accessor) throw new Error(`Missing accessor ${accessorIndex}`);

    const bufferView = accessor.bufferView !== undefined ? json.bufferViews?.[accessor.bufferView] : undefined;
    if (!bufferView) throw new Error(`Missing bufferView for accessor ${accessorIndex}`);

    const byteOffset = (accessor.byteOffset || 0) + (bufferView.byteOffset || 0);
    const componentSize = componentBytes(accessor.componentType);
    const numComponents = numComponentsForType(accessor.type);
    const stride = bufferView.byteStride || componentSize * numComponents;
    const count = accessor.count ?? 0;

    if (stride === componentSize * numComponents) {
        const totalBytes = count * stride;
        const slice = bin.subarray(byteOffset, byteOffset + totalBytes);
        return normalizeAccessorArray(ArrayType, accessor, slice);
    }

    const out = new ArrayType(count * numComponents);
    for (let i = 0; i < count; i++) {
        const base = byteOffset + i * stride;
        for (let c = 0; c < numComponents; c++) {
            out[i * numComponents + c] = readComponent(bin, base + c * componentSize, accessor.componentType);
        }
    }
    return out;
}

/**
 * @param {AccessorArrayType} ArrayType
 * @param {GltfAccessor} accessor
 * @param {Uint8Array} slice
 * @returns {Float32Array | Uint32Array}
 */
function normalizeAccessorArray(ArrayType, accessor, slice) {
    if (ArrayType === Float32Array && accessor.componentType === 5126) {
        return new Float32Array(slice.buffer, slice.byteOffset, slice.byteLength / 4);
    }
    if (ArrayType === Uint32Array && accessor.componentType === 5125) {
        return new Uint32Array(slice.buffer, slice.byteOffset, slice.byteLength / 4);
    }
    if (ArrayType === Uint32Array && accessor.componentType === 5123) {
        const src = new Uint16Array(slice.buffer, slice.byteOffset, slice.byteLength / 2);
        const out = new Uint32Array(src.length);
        out.set(src);
        return out;
    }
    if (ArrayType === Float32Array && accessor.componentType === 5123) {
        const src = new Uint16Array(slice.buffer, slice.byteOffset, slice.byteLength / 2);
        const out = new Float32Array(src.length);
        out.set(src);
        return out;
    }
    throw new Error(`Unsupported accessor combo: ${accessor.componentType} -> ${ArrayType.name}`);
}

/**
 * @param {Uint8Array} bin
 * @param {number} offset
 * @param {number | undefined} componentType
 * @returns {number}
 */
function readComponent(bin, offset, componentType) {
    const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
    switch (componentType) {
        case 5126: return view.getFloat32(offset, true);
        case 5125: return view.getUint32(offset, true);
        case 5123: return view.getUint16(offset, true);
        case 5121: return view.getUint8(offset);
        default: throw new Error(`Unsupported component type ${componentType}`);
    }
}

/** @param {number | undefined} componentType */
function componentBytes(componentType) {
    switch (componentType) {
        case 5126: return 4;
        case 5125: return 4;
        case 5123: return 2;
        case 5121: return 1;
        default: throw new Error(`Unsupported component type ${componentType}`);
    }
}

/** @param {string | undefined} type */
function numComponentsForType(type) {
    switch (type) {
        case 'SCALAR': return 1;
        case 'VEC2': return 2;
        case 'VEC3': return 3;
        case 'VEC4': return 4;
        default: throw new Error(`Unsupported accessor type ${type}`);
    }
}

/** @param {number} vertexCount */
function generateSequentialIndices(vertexCount) {
    const indices = new Uint32Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) indices[i] = i;
    return indices;
}

/**
 * Merge multiple meshes into one for a single Rapier trimesh collider.
 * @param {ParsedMesh[]} meshes
 */
export function mergeMeshes(meshes) {
    let totalVerts = 0;
    let totalIndices = 0;
    for (const mesh of meshes) {
        totalVerts += mesh.positions.length;
        totalIndices += mesh.indices.length;
    }

    const positions = new Float32Array(totalVerts);
    const indices = new Uint32Array(totalIndices);
    let vOffset = 0;
    let iOffset = 0;
    let vertexBase = 0;

    for (const mesh of meshes) {
        positions.set(mesh.positions, vOffset);
        vOffset += mesh.positions.length;
        mesh.indices.forEach((index, i) => {
            indices[iOffset + i] = index + vertexBase;
        });
        iOffset += mesh.indices.length;
        vertexBase += mesh.positions.length / 3;
    }

    return { positions, indices };
}

/**
 * Apply uniform scale and Y-axis rotation to mesh vertices (for collider alignment).
 * @param {Float32Array} positions
 * @param {number} scale
 * @param {number} rotY
 */
export function transformPositions(positions, scale = 1, rotY = 0) {
    if (scale === 1 && rotY === 0) return positions;
    const out = new Float32Array(positions.length);
    const cosY = Math.cos(rotY);
    const sinY = Math.sin(rotY);
    for (let i = 0; i < positions.length; i += 3) {
        const x = (positions[i] ?? 0) * scale;
        const y = (positions[i + 1] ?? 0) * scale;
        const z = (positions[i + 2] ?? 0) * scale;
        out[i] = x * cosY + z * sinY;
        out[i + 1] = y;
        out[i + 2] = -x * sinY + z * cosY;
    }
    return out;
}

/** @typedef {{ center: [number, number, number], halfExtent: [number, number, number], radius: number }} MeshBounds */

/**
 * @param {Float32Array} positions
 * @returns {MeshBounds}
 */
export function computeMeshBounds(positions) {
    let minX = Infinity; let minY = Infinity; let minZ = Infinity;
    let maxX = -Infinity; let maxY = -Infinity; let maxZ = -Infinity;
    for (let i = 0; i < positions.length; i += 3) {
        const x = positions[i] ?? 0;
        const y = positions[i + 1] ?? 0;
        const z = positions[i + 2] ?? 0;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (z < minZ) minZ = z;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        if (z > maxZ) maxZ = z;
    }
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const cz = (minZ + maxZ) * 0.5;
    const hx = (maxX - minX) * 0.5;
    const hy = (maxY - minY) * 0.5;
    const hz = (maxZ - minZ) * 0.5;
    return {
        center: [cx, cy, cz],
        halfExtent: [hx, hy, hz],
        radius: Math.hypot(hx, hy, hz),
    };
}

/** Node names that mark collision-only geometry (`Track_col`, `wall_COL`…). */
export const COLLISION_NODE_SUFFIX = /_col$/i;

/**
 * The meshes a model zone collides with. In order of preference:
 *   1. `collisionMesh`: the node or mesh with that name,
 *   2. every node named `*_col`,
 *   3. the render meshes.
 * Collision-only meshes (1 and 2) are never rendered (`collisionOnlyNames`).
 * @param {ParsedMesh[]} meshes
 * @param {string | undefined} collisionMesh
 * @returns {{ meshes: ParsedMesh[], names: string[], authored: boolean }}
 */
export function selectCollisionMeshes(meshes, collisionMesh) {
    const label = (/** @type {ParsedMesh} */ m) => m.nodeName ?? m.name ?? '';
    if (collisionMesh) {
        const named = meshes.filter((m) => m.nodeName === collisionMesh || m.name === collisionMesh);
        if (named.length) return { meshes: named, names: [...new Set(named.map(label))], authored: true };
        console.warn(`[TRACK] collisionMesh "${collisionMesh}" not found in model; using the render mesh`);
    }
    const colNodes = meshes.filter((m) => COLLISION_NODE_SUFFIX.test(m.nodeName ?? m.name ?? ''));
    if (colNodes.length) return { meshes: colNodes, names: [...new Set(colNodes.map(label))], authored: true };
    const render = meshes.filter((m) => !(collisionMesh && (m.nodeName === collisionMesh || m.name === collisionMesh)));
    return { meshes: render, names: [...new Set(render.map(label))], authored: false };
}

/**
 * Node names to hide from rendering: `collisionMesh` and every `*_col` node.
 * @param {ParsedMesh[]} meshes
 * @param {string | undefined} collisionMesh
 */
export function collisionOnlyNames(meshes, collisionMesh) {
    const names = new Set(collisionMesh ? [collisionMesh] : []);
    for (const m of meshes) {
        const n = m.nodeName ?? m.name;
        if (n && COLLISION_NODE_SUFFIX.test(n)) names.add(n);
    }
    return [...names];
}
