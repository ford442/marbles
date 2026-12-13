/**
 * mesh_tools.cpp: author-time mesh processing for imported GLB track pieces.
 *
 * Built as its own Emscripten module (public/wasm/mesh_tools.{js,wasm}). Only
 * the map editor and `level:lab` load it, lazily (src/mesh-tools/). The game
 * runtime, ranked replays and the server verifier never do: they read the
 * colliders this module *baked* into the map (`bakedCollider`), so the
 * decomposition never has to be reproduced bit for bit on another machine.
 *
 * Embind API (every array argument is a Float32Array / Uint32Array; every
 * result is a plain object holding freshly copied typed arrays, or
 * `{ error: string }` when the input is invalid):
 *
 *   weld(positions, indices, epsilon)
 *       → { positions, indices, remap }
 *     Merge vertices within `epsilon` (Euclidean) of an earlier kept vertex
 *     and drop triangles that became degenerate. Mirrored exactly by the JS
 *     fallback `weldJs` in src/mesh-tools/weld.ts: tests/test_mesh_tools_parity.js
 *     holds the two to identical output.
 *
 *   simplify(positions, indices, targetError, lockBorder)
 *       → { positions, indices, error }
 *     meshopt_simplify bounded by error only (target error is relative to
 *     the mesh extent, as in meshoptimizer), then unused vertices dropped.
 *
 *   convexDecompose(positions, indices, { maxHulls, resolution, maxVertsPerHull,
 *                                         minVolumePercentError?, maxRecursionDepth? })
 *       → { hulls: [{ positions, indices }] }
 *     V-HACD 4, synchronous and single-threaded.
 *
 *   optimizeForRender(positions, indices, overdrawThreshold)
 *       → { positions, indices, remap }
 *     Vertex cache → overdraw → vertex fetch. `remap[old] = new` (or
 *     0xFFFFFFFF for unused vertices) lets callers reorder other streams.
 *
 *   version() → "meshoptimizer <n>; v-hacd 4.1"
 *
 * Float rules are those of marble_physics: no -ffast-math, -ffp-contract=off.
 */
#include <emscripten/bind.h>
#include <emscripten/val.h>

#include <array>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <string>
#include <unordered_map>
#include <vector>

#include "meshoptimizer.h"
#include "VHACD.h"

using emscripten::val;

namespace {

constexpr uint32_t kUnused = 0xFFFFFFFFu;

// ── JS <-> C++ copies ────────────────────────────────────────────────────────

std::vector<float> toFloats(const val& array) {
    return emscripten::convertJSArrayToNumberVector<float>(array);
}

std::vector<uint32_t> toIndices(const val& array) {
    return emscripten::convertJSArrayToNumberVector<uint32_t>(array);
}

/** A JS-owned copy of `data` (`slice()` detaches it from the WASM heap). */
template <typename T>
val copyOut(const std::vector<T>& data) {
    return val(emscripten::typed_memory_view(data.size(), data.data())).call<val>("slice");
}

val errorResult(const char* message) {
    val out = val::object();
    out.set("error", std::string(message));
    return out;
}

/** Shared input checks: xyz triples, whole triangles, indices in range. */
const char* validateMesh(const std::vector<float>& positions, const std::vector<uint32_t>& indices) {
    if (positions.size() % 3 != 0) return "positions length must be a multiple of 3";
    if (indices.size() % 3 != 0) return "indices length must be a multiple of 3";
    const size_t vertexCount = positions.size() / 3;
    for (uint32_t index : indices) {
        if (index >= vertexCount) return "index out of range";
    }
    return nullptr;
}

// ── weld ─────────────────────────────────────────────────────────────────────

struct CellKey {
    double x;
    double y;
    double z;
    bool operator==(const CellKey& o) const { return x == o.x && y == o.y && z == o.z; }
};

struct CellKeyHash {
    size_t operator()(const CellKey& k) const {
        uint64_t bits[3];
        std::memcpy(&bits[0], &k.x, sizeof(double));
        std::memcpy(&bits[1], &k.y, sizeof(double));
        std::memcpy(&bits[2], &k.z, sizeof(double));
        uint64_t h = 0xcbf29ce484222325ull;
        for (uint64_t b : bits) {
            h ^= b;
            h *= 0x100000001b3ull;
        }
        return static_cast<size_t>(h ^ (h >> 32));
    }
};

/**
 * The weld algorithm (src/mesh-tools/weld.ts mirrors it step for step):
 *
 * Vertices are visited in order. Every comparison is in double precision on
 * the float32 inputs, so it is exact enough to be reproduced in JS.
 *   - A vertex with a non-finite component is always kept, and nothing is merged into it.
 *   - epsilon > 0: the cell is floor(v / epsilon) per axis. Look through the 27
 *     neighbouring cells for kept vertices k with |v - k|² <= epsilon². Merge
 *     into the *lowest* such output index (so hash order never matters).
 *     Otherwise keep v and register it in its cell.
 *   - epsilon <= 0: merge only exact duplicates (cell = the coordinates).
 * Kept vertices keep their original float32 values: welding moves nothing.
 * After remapping, triangles with two equal corners are dropped.
 * Every cell coordinate is computed as `c + 0.0`, which folds -0 into +0
 * (JS map keys do the same).
 */
struct WeldResult {
    std::vector<float> positions;
    std::vector<uint32_t> indices;
    std::vector<uint32_t> remap;
};

WeldResult weldMesh(const std::vector<float>& positions, const std::vector<uint32_t>& indices, double epsilon) {
    WeldResult out;
    const size_t vertexCount = positions.size() / 3;
    out.remap.assign(vertexCount, 0);
    out.positions.reserve(positions.size());

    const bool exact = !(epsilon > 0.0);
    const double eps2 = exact ? 0.0 : epsilon * epsilon;
    std::unordered_map<CellKey, std::vector<uint32_t>, CellKeyHash> grid;
    grid.reserve(vertexCount);

    for (size_t i = 0; i < vertexCount; ++i) {
        const double x = static_cast<double>(positions[i * 3]);
        const double y = static_cast<double>(positions[i * 3 + 1]);
        const double z = static_cast<double>(positions[i * 3 + 2]);
        const uint32_t next = static_cast<uint32_t>(out.positions.size() / 3);

        if (!std::isfinite(x) || !std::isfinite(y) || !std::isfinite(z)) {
            out.remap[i] = next;
            out.positions.insert(out.positions.end(), &positions[i * 3], &positions[i * 3] + 3);
            continue;
        }

        const double cx = exact ? x : std::floor(x / epsilon);
        const double cy = exact ? y : std::floor(y / epsilon);
        const double cz = exact ? z : std::floor(z / epsilon);
        const int reach = exact ? 0 : 1;

        uint32_t best = kUnused;
        for (int dx = -reach; dx <= reach; ++dx) {
            for (int dy = -reach; dy <= reach; ++dy) {
                for (int dz = -reach; dz <= reach; ++dz) {
                    const CellKey key{ cx + static_cast<double>(dx), cy + static_cast<double>(dy), cz + static_cast<double>(dz) };
                    const auto found = grid.find(key);
                    if (found == grid.end()) continue;
                    for (uint32_t k : found->second) {
                        if (k >= best) break; // lists are ascending
                        const double kx = static_cast<double>(out.positions[k * 3]);
                        const double ky = static_cast<double>(out.positions[k * 3 + 1]);
                        const double kz = static_cast<double>(out.positions[k * 3 + 2]);
                        const double ddx = x - kx;
                        const double ddy = y - ky;
                        const double ddz = z - kz;
                        const double d2 = ddx * ddx + ddy * ddy + ddz * ddz;
                        if (d2 <= eps2) best = k;
                    }
                }
            }
        }

        if (best != kUnused) {
            out.remap[i] = best;
            continue;
        }
        out.remap[i] = next;
        out.positions.insert(out.positions.end(), &positions[i * 3], &positions[i * 3] + 3);
        grid[CellKey{ cx + 0.0, cy + 0.0, cz + 0.0 }].push_back(next);
    }

    out.indices.reserve(indices.size());
    for (size_t t = 0; t + 2 < indices.size(); t += 3) {
        const uint32_t a = out.remap[indices[t]];
        const uint32_t b = out.remap[indices[t + 1]];
        const uint32_t c = out.remap[indices[t + 2]];
        if (a == b || b == c || a == c) continue;
        out.indices.push_back(a);
        out.indices.push_back(b);
        out.indices.push_back(c);
    }
    return out;
}

val weld(const val& jsPositions, const val& jsIndices, double epsilon) {
    const std::vector<float> positions = toFloats(jsPositions);
    const std::vector<uint32_t> indices = toIndices(jsIndices);
    if (const char* problem = validateMesh(positions, indices)) return errorResult(problem);
    if (std::isnan(epsilon)) return errorResult("epsilon must be a number");

    const WeldResult r = weldMesh(positions, indices, epsilon);
    val out = val::object();
    out.set("positions", copyOut(r.positions));
    out.set("indices", copyOut(r.indices));
    out.set("remap", copyOut(r.remap));
    return out;
}

// ── simplify ─────────────────────────────────────────────────────────────────

/** Drop vertices no index references (meshopt_optimizeVertexFetch keeps first-use order). */
void compactVertices(std::vector<float>& positions, std::vector<uint32_t>& indices) {
    const size_t vertexCount = positions.size() / 3;
    std::vector<float> compact(positions.size());
    const size_t kept = meshopt_optimizeVertexFetch(
        compact.data(), indices.data(), indices.size(), positions.data(), vertexCount, sizeof(float) * 3);
    compact.resize(kept * 3);
    positions.swap(compact);
}

val simplify(const val& jsPositions, const val& jsIndices, double targetError, bool lockBorder) {
    std::vector<float> positions = toFloats(jsPositions);
    const std::vector<uint32_t> indices = toIndices(jsIndices);
    if (const char* problem = validateMesh(positions, indices)) return errorResult(problem);
    if (!(targetError >= 0.0)) return errorResult("targetError must be >= 0");

    std::vector<uint32_t> simplified(indices.size());
    float resultError = 0.0f;
    const unsigned int options = lockBorder ? meshopt_SimplifyLockBorder : 0u;
    const size_t count = meshopt_simplify(
        simplified.data(), indices.data(), indices.size(),
        positions.data(), positions.size() / 3, sizeof(float) * 3,
        /* target_index_count */ 0, static_cast<float>(targetError), options, &resultError);
    simplified.resize(count);
    compactVertices(positions, simplified);

    val out = val::object();
    out.set("positions", copyOut(positions));
    out.set("indices", copyOut(simplified));
    out.set("error", static_cast<double>(resultError));
    return out;
}

// ── convexDecompose ──────────────────────────────────────────────────────────

uint32_t optionU32(const val& options, const char* name, uint32_t fallback, uint32_t lo, uint32_t hi) {
    if (!options.isUndefined() && !options.isNull()) {
        const val v = options[name];
        if (v.isNumber()) {
            const double d = v.as<double>();
            if (d >= static_cast<double>(lo) && d <= static_cast<double>(hi)) return static_cast<uint32_t>(d);
        }
    }
    return fallback;
}

double optionF64(const val& options, const char* name, double fallback) {
    if (!options.isUndefined() && !options.isNull()) {
        const val v = options[name];
        if (v.isNumber()) return v.as<double>();
    }
    return fallback;
}

val convexDecompose(const val& jsPositions, const val& jsIndices, const val& options) {
    const std::vector<float> positions = toFloats(jsPositions);
    const std::vector<uint32_t> indices = toIndices(jsIndices);
    if (const char* problem = validateMesh(positions, indices)) return errorResult(problem);
    if (indices.empty()) return errorResult("mesh has no triangles");

    VHACD::IVHACD::Parameters params;
    params.m_asyncACD = false;
    params.m_maxConvexHulls = optionU32(options, "maxHulls", 16, 1, 1024);
    params.m_resolution = optionU32(options, "resolution", 100000, 10000, 64000000);
    params.m_maxNumVerticesPerCH = optionU32(options, "maxVertsPerHull", 32, 4, 1024);
    params.m_maxRecursionDepth = optionU32(options, "maxRecursionDepth", 10, 1, 20);
    params.m_minimumVolumePercentErrorAllowed = optionF64(options, "minVolumePercentError", 1.0);

    VHACD::IVHACD* vhacd = VHACD::CreateVHACD();
    const bool ok = vhacd->Compute(
        positions.data(), static_cast<uint32_t>(positions.size() / 3),
        indices.data(), static_cast<uint32_t>(indices.size() / 3), params);
    if (!ok) {
        vhacd->Release();
        return errorResult("V-HACD failed");
    }

    val hulls = val::array();
    const uint32_t hullCount = vhacd->GetNConvexHulls();
    for (uint32_t h = 0; h < hullCount; ++h) {
        VHACD::IVHACD::ConvexHull hull;
        if (!vhacd->GetConvexHull(h, hull)) continue;
        std::vector<float> hullPositions;
        hullPositions.reserve(hull.m_points.size() * 3);
        for (const VHACD::Vertex& p : hull.m_points) {
            hullPositions.push_back(static_cast<float>(p.mX));
            hullPositions.push_back(static_cast<float>(p.mY));
            hullPositions.push_back(static_cast<float>(p.mZ));
        }
        std::vector<uint32_t> hullIndices;
        hullIndices.reserve(hull.m_triangles.size() * 3);
        for (const VHACD::Triangle& t : hull.m_triangles) {
            hullIndices.push_back(t.mI0);
            hullIndices.push_back(t.mI1);
            hullIndices.push_back(t.mI2);
        }
        val entry = val::object();
        entry.set("positions", copyOut(hullPositions));
        entry.set("indices", copyOut(hullIndices));
        hulls.call<void>("push", entry);
    }
    vhacd->Clean();
    vhacd->Release();

    val out = val::object();
    out.set("hulls", hulls);
    return out;
}

// ── optimizeForRender ────────────────────────────────────────────────────────

val optimizeForRender(const val& jsPositions, const val& jsIndices, double overdrawThreshold) {
    const std::vector<float> positions = toFloats(jsPositions);
    std::vector<uint32_t> indices = toIndices(jsIndices);
    if (const char* problem = validateMesh(positions, indices)) return errorResult(problem);
    const size_t vertexCount = positions.size() / 3;
    const size_t stride = sizeof(float) * 3;

    meshopt_optimizeVertexCache(indices.data(), indices.data(), indices.size(), vertexCount);
    const float threshold = overdrawThreshold > 0.0 ? static_cast<float>(overdrawThreshold) : 1.05f;
    meshopt_optimizeOverdraw(indices.data(), indices.data(), indices.size(), positions.data(), vertexCount, stride, threshold);

    std::vector<uint32_t> remap(vertexCount);
    const size_t kept = meshopt_optimizeVertexFetchRemap(remap.data(), indices.data(), indices.size(), vertexCount);
    meshopt_remapIndexBuffer(indices.data(), indices.data(), indices.size(), remap.data());
    std::vector<float> reordered(kept * 3);
    meshopt_remapVertexBuffer(reordered.data(), positions.data(), vertexCount, stride, remap.data());

    val out = val::object();
    out.set("positions", copyOut(reordered));
    out.set("indices", copyOut(indices));
    out.set("remap", copyOut(remap));
    return out;
}

std::string version() {
    return "meshoptimizer " + std::to_string(MESHOPTIMIZER_VERSION) + "; v-hacd 4.1";
}

} // namespace

EMSCRIPTEN_BINDINGS(mesh_tools) {
    emscripten::function("weld", &weld);
    emscripten::function("simplify", &simplify);
    emscripten::function("convexDecompose", &convexDecompose);
    emscripten::function("optimizeForRender", &optimizeForRender);
    emscripten::function("version", &version);
}
