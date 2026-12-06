/**
 * marble_physics.cpp
 *
 * Custom C++ WebAssembly module for the Marbles 3D game.
 * Provides high-performance math and physics helpers that complement
 * the Rapier3D JavaScript physics engine.
 *
 * Exposed via Embind so every function is callable from JavaScript as:
 *   const api = await MarblePhysicsModule();
 *   api.computeDopplerRate(...);
 *
 * Build with:
 *   cd wasm && ./build.sh
 * Output lands in public/wasm/ and is served statically by Vite.
 */

#include <emscripten/bind.h>
#include <cmath>
#include <algorithm>

#ifdef __wasm_simd128__
#include <wasm_simd128.h>

// ── AoS3 <-> SoA4 transpose ────────────────────────────────────────────────────
//
// The batch kernels below operate on 4 entities per iteration, but their
// input/output buffers pack xyz interleaved per entity (AoS) while the SIMD
// math wants one lane per entity (SoA). WASM SIMD128 has no strided-gather
// instruction, so the standard technique is to load/store the 4 vec3s
// (12 contiguous floats = exactly 3 v128 words) and shuffle between layouts,
// rather than gathering/scattering lane-by-lane with scalar loads/stores.

/** Deinterleaves 4 packed vec3s (12 contiguous floats at `ptr`) into SoA lanes. */
inline void loadVec3x4(const float* ptr, v128_t& outX, v128_t& outY, v128_t& outZ) {
    const v128_t in0 = wasm_v128_load(ptr);       // [x0,y0,z0,x1]
    const v128_t in1 = wasm_v128_load(ptr + 4);   // [y1,z1,x2,y2]
    const v128_t in2 = wasm_v128_load(ptr + 8);   // [z2,x3,y3,z3]

    const v128_t abX = wasm_i32x4_shuffle(in0, in1, 0, 3, 6, 6);
    outX = wasm_i32x4_shuffle(abX, in2, 0, 1, 2, 5);

    const v128_t abY = wasm_i32x4_shuffle(in0, in1, 1, 4, 7, 7);
    outY = wasm_i32x4_shuffle(abY, in2, 0, 1, 2, 6);

    const v128_t abZ = wasm_i32x4_shuffle(in0, in1, 2, 5, 5, 5);
    outZ = wasm_i32x4_shuffle(abZ, in2, 0, 1, 4, 7);
}

/** Interleaves SoA x/y/z lanes back into 4 packed vec3s (12 contiguous floats at `ptr`). */
inline void storeVec3x4(float* ptr, v128_t x, v128_t y, v128_t z) {
    const v128_t xy01 = wasm_i32x4_shuffle(x, y, 0, 4, 1, 5); // [x0,y0,x1,y1]
    const v128_t xy23 = wasm_i32x4_shuffle(x, y, 2, 6, 3, 7); // [x2,y2,x3,y3]

    const v128_t out0 = wasm_i32x4_shuffle(xy01, z, 0, 1, 4, 2); // [x0,y0,z0,x1]

    const v128_t zx   = wasm_i32x4_shuffle(z, xy23, 1, 4, 5, 1);
    const v128_t out1 = wasm_i32x4_shuffle(xy01, zx, 3, 4, 5, 6); // [y1,z1,x2,y2]

    const v128_t out2 = wasm_i32x4_shuffle(z, xy23, 2, 6, 7, 3); // [z2,x3,y3,z3]

    wasm_v128_store(ptr,     out0);
    wasm_v128_store(ptr + 4, out1);
    wasm_v128_store(ptr + 8, out2);
}
#endif // __wasm_simd128__

// ── Audio ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Doppler playback-rate multiplier for a moving audio source (marble) heard
 * by a stationary listener (camera). Projects the source velocity onto the
 * listener->source axis and scales it by an approximate reference speed,
 * clamping to keep the pitch shift musical rather than physically literal.
 *
 * @param vx,vy,vz Source (marble) velocity.
 * @param camX,camY,camZ Listener (camera) position.
 * @param marbleX,marbleY,marbleZ Source (marble) position.
 * @param speedOfSound Reference speed used to scale the shift.
 * @param maxShift Clamp fraction, e.g. 0.3 for +/-30%.
 * @returns Playback-rate multiplier, 1.0 = no shift.
 */
float computeDopplerRate(float vx, float vy, float vz,
                          float camX, float camY, float camZ,
                          float marbleX, float marbleY, float marbleZ,
                          float speedOfSound, float maxShift) {
    const float dx = camX - marbleX, dy = camY - marbleY, dz = camZ - marbleZ;
    const float dist = std::sqrt(dx * dx + dy * dy + dz * dz);
    if (dist < 1e-5f || speedOfSound < 1e-5f) return 1.0f;
    const float radial = (vx * dx + vy * dy + vz * dz) / dist;
    const float rate = 1.0f + radial / speedOfSound;
    return std::clamp(rate, 1.0f - maxShift, 1.0f + maxShift);
}

// ── Force Fields ──────────────────────────────────────────────────────────────

/** Shared scalar kernel used by both Embind and batch entry points. */
inline void computeForceFieldVec(float fieldX, float fieldY, float fieldZ,
                                 float marbleX, float marbleY, float marbleZ,
                                 float strength, float falloffExp,
                                 float minDist, float maxDist, float softening,
                                 float& outX, float& outY, float& outZ) {
    const float dx = fieldX - marbleX;
    const float dy = fieldY - marbleY;
    const float dz = fieldZ - marbleZ;
    const float dist = std::sqrt(dx * dx + dy * dy + dz * dz);

    if (dist > maxDist || dist < 1e-6f) {
        outX = outY = outZ = 0.f;
        return;
    }

    const float clampedDist = std::max(dist, minDist);
    const float falloff     = std::pow(clampedDist, falloffExp) + softening;
    const float forceMag    = strength / falloff;

    outX = (dx / dist) * forceMag;
    outY = (dy / dist) * forceMag;
    outZ = (dz / dist) * forceMag;
}

/**
 * Computes the gravitational-style impulse a point force-field exerts on a
 * marble at the given position.
 *
 * The force magnitude follows an inverse power law:
 *   F = strength / (clamp(dist, minDist)^falloffExp + softening)
 *
 * @param fieldX/Y/Z   Origin of the force field (e.g. black-hole position).
 * @param marbleX/Y/Z  Position of the marble.
 * @param strength     Positive = attract, negative = repel.
 * @param falloffExp   Exponent for distance falloff (2.0 = inverse-square).
 * @param minDist      Minimum clamped distance to avoid singularity.
 * @param maxDist      Beyond this distance the force is zero.
 * @param softening    Added to the falloff denominator (magnet uses 1.0).
 * @returns            Force vector {x, y, z} to apply as an impulse.
 */
/** Writes force xyz into a HEAPF32 buffer (3 floats) — avoids Embind object alloc. */
void computeForceFieldOut(uintptr_t outPtr,
                          float fieldX, float fieldY, float fieldZ,
                          float marbleX, float marbleY, float marbleZ,
                          float strength, float falloffExp,
                          float minDist, float maxDist, float softening) {
    float* out = reinterpret_cast<float*>(outPtr);
    computeForceFieldVec(fieldX, fieldY, fieldZ,
                         marbleX, marbleY, marbleZ,
                         strength, falloffExp, minDist, maxDist, softening,
                         out[0], out[1], out[2]);
}

emscripten::val computeForceField(float fieldX, float fieldY, float fieldZ,
                                   float marbleX, float marbleY, float marbleZ,
                                   float strength, float falloffExp,
                                   float minDist, float maxDist,
                                   float softening = 0.f) {
    emscripten::val result = emscripten::val::object();
    float fx, fy, fz;
    computeForceFieldVec(fieldX, fieldY, fieldZ,
                         marbleX, marbleY, marbleZ,
                         strength, falloffExp, minDist, maxDist, softening,
                         fx, fy, fz);
    result.set("x", fx);
    result.set("y", fy);
    result.set("z", fz);
    return result;
}

/** Scalar fallback: processes every entity one at a time. */
inline void computeForceFieldsBatchScalar(float* positions, float* strengths, float* out, int count,
                                          float fieldX, float fieldY, float fieldZ,
                                          float falloffExp, float minDist, float maxDist,
                                          float softening, int startIndex = 0) {
    for (int i = startIndex; i < count; ++i) {
        const int base = i * 3;
        float fx, fy, fz;
        computeForceFieldVec(fieldX, fieldY, fieldZ,
                             positions[base], positions[base + 1], positions[base + 2],
                             strengths[i], falloffExp, minDist, maxDist, softening,
                             fx, fy, fz);
        out[base]     = fx;
        out[base + 1] = fy;
        out[base + 2] = fz;
    }
}

#ifdef __wasm_simd128__
/**
 * SIMD kernel: processes 4 entities per iteration.
 *
 * The dx/dy/dz displacement, squared distance, sqrt and the final
 * normalize-and-scale are all done 4-wide across entities deinterleaved into
 * SoA lanes via `loadVec3x4`/`storeVec3x4`. `std::pow` has no WASM SIMD128
 * intrinsic for a runtime-variable exponent, so the falloff term is computed
 * per-lane and folded back into the vector pipeline for the remaining
 * (already-vectorized) division and scale steps.
 * The remainder (count % 4) falls back to the scalar kernel above.
 */
inline void computeForceFieldsBatchSimd(float* positions, float* strengths, float* out, int count,
                                        float fieldX, float fieldY, float fieldZ,
                                        float falloffExp, float minDist, float maxDist,
                                        float softening) {
    const v128_t vFieldX    = wasm_f32x4_splat(fieldX);
    const v128_t vFieldY    = wasm_f32x4_splat(fieldY);
    const v128_t vFieldZ    = wasm_f32x4_splat(fieldZ);
    const v128_t vMinDist   = wasm_f32x4_splat(minDist);
    const v128_t vMaxDist   = wasm_f32x4_splat(maxDist);
    const v128_t vSoftening = wasm_f32x4_splat(softening);
    const v128_t vEpsilon   = wasm_f32x4_splat(1e-6f);
    const v128_t vZero      = wasm_f32x4_splat(0.0f);
    const v128_t vOne       = wasm_f32x4_splat(1.0f);

    const int simdCount = count - (count % 4);
    int i = 0;
    for (; i < simdCount; i += 4) {
        const int base = i * 3;

        v128_t px, py, pz;
        loadVec3x4(positions + base, px, py, pz);
        const v128_t vStrength = wasm_v128_load(&strengths[i]);

        const v128_t dx = wasm_f32x4_sub(vFieldX, px);
        const v128_t dy = wasm_f32x4_sub(vFieldY, py);
        const v128_t dz = wasm_f32x4_sub(vFieldZ, pz);

        const v128_t distSq = wasm_f32x4_add(
            wasm_f32x4_add(wasm_f32x4_mul(dx, dx), wasm_f32x4_mul(dy, dy)),
            wasm_f32x4_mul(dz, dz));
        const v128_t dist = wasm_f32x4_sqrt(distSq);
        const v128_t clampedDist = wasm_f32x4_max(dist, vMinDist);

        float clampedArr[4];
        wasm_v128_store(clampedArr, clampedDist);
        float falloffArr[4];
        for (int k = 0; k < 4; ++k) falloffArr[k] = std::pow(clampedArr[k], falloffExp);
        const v128_t falloff = wasm_f32x4_add(wasm_v128_load(falloffArr), vSoftening);

        const v128_t forceMag = wasm_f32x4_div(vStrength, falloff);
        const v128_t invDist  = wasm_f32x4_div(vOne, dist);
        const v128_t scale    = wasm_f32x4_mul(invDist, forceMag);

        // The scalar kernel's cut-off (`dist > maxDist || dist < 1e-6`),
        // not its negation: a NaN distance fails both comparisons, so it is
        // not zeroed and comes out as NaN, as in the scalar and JS paths.
        const v128_t zeroMask = wasm_v128_or(
            wasm_f32x4_gt(dist, vMaxDist),
            wasm_f32x4_lt(dist, vEpsilon));

        const v128_t fx = wasm_v128_bitselect(vZero, wasm_f32x4_mul(dx, scale), zeroMask);
        const v128_t fy = wasm_v128_bitselect(vZero, wasm_f32x4_mul(dy, scale), zeroMask);
        const v128_t fz = wasm_v128_bitselect(vZero, wasm_f32x4_mul(dz, scale), zeroMask);

        storeVec3x4(out + base, fx, fy, fz);
    }

    computeForceFieldsBatchScalar(positions, strengths, out, count,
                                  fieldX, fieldY, fieldZ, falloffExp, minDist, maxDist,
                                  softening, i);
}
#endif // __wasm_simd128__

/**
 * Batched force-field evaluation writing directly into a HEAPF32 buffer.
 *
 * Layout (all float32):
 *   positions[i*3+0..2] = marble xyz
 *   strengths[i]        = per-marble strength (e.g. mass * base force)
 *   out[i*3+0..2]       = resulting force xyz
 */
void computeForceFieldsBatch(uintptr_t positionsPtr, uintptr_t strengthsPtr,
                             uintptr_t outPtr, int count,
                             float fieldX, float fieldY, float fieldZ,
                             float falloffExp, float minDist, float maxDist,
                             float softening) {
    if (count <= 0) return;

    float* positions = reinterpret_cast<float*>(positionsPtr);
    float* strengths = reinterpret_cast<float*>(strengthsPtr);
    float* out       = reinterpret_cast<float*>(outPtr);

#ifdef __wasm_simd128__
    computeForceFieldsBatchSimd(positions, strengths, out, count,
                                fieldX, fieldY, fieldZ, falloffExp, minDist, maxDist, softening);
#else
    computeForceFieldsBatchScalar(positions, strengths, out, count,
                                  fieldX, fieldY, fieldZ, falloffExp, minDist, maxDist, softening);
#endif
}

// ── Spring / Constraint Force ─────────────────────────────────────────────────

inline void computeSpringForceVec(float marbleX, float marbleY, float marbleZ,
                                  float anchorX, float anchorY, float anchorZ,
                                  float restLength, float stiffness, float damping,
                                  float velX, float velY, float velZ,
                                  float& outX, float& outY, float& outZ) {
    const float dx   = anchorX - marbleX;
    const float dy   = anchorY - marbleY;
    const float dz   = anchorZ - marbleZ;
    const float dist = std::sqrt(dx * dx + dy * dy + dz * dz);

    if (dist < 1e-6f) {
        outX = outY = outZ = 0.f;
        return;
    }

    const float nx = dx / dist;
    const float ny = dy / dist;
    const float nz = dz / dist;

    const float extension    = dist - restLength;
    const float velAlongAxis = velX * nx + velY * ny + velZ * nz;
    const float fMag         = stiffness * extension - damping * velAlongAxis;

    outX = nx * fMag;
    outY = ny * fMag;
    outZ = nz * fMag;
}

void computeSpringForceOut(uintptr_t outPtr,
                           float marbleX, float marbleY, float marbleZ,
                           float anchorX, float anchorY, float anchorZ,
                           float restLength, float stiffness, float damping,
                           float velX, float velY, float velZ) {
    float* out = reinterpret_cast<float*>(outPtr);
    computeSpringForceVec(marbleX, marbleY, marbleZ,
                          anchorX, anchorY, anchorZ,
                          restLength, stiffness, damping,
                          velX, velY, velZ,
                          out[0], out[1], out[2]);
}

/**
 * Hooke's-law spring between a marble and an anchor point, with velocity
 * damping along the spring axis.
 */
emscripten::val computeSpringForce(float marbleX, float marbleY, float marbleZ,
                                    float anchorX, float anchorY, float anchorZ,
                                    float restLength, float stiffness, float damping,
                                    float velX, float velY, float velZ) {
    emscripten::val result = emscripten::val::object();
    float fx, fy, fz;
    computeSpringForceVec(marbleX, marbleY, marbleZ,
                          anchorX, anchorY, anchorZ,
                          restLength, stiffness, damping,
                          velX, velY, velZ,
                          fx, fy, fz);
    result.set("x", fx);
    result.set("y", fy);
    result.set("z", fz);
    return result;
}

// ── Segments ──────────────────────────────────────────────────────────────────

inline void closestPointOnSegmentVec(float p0x, float p0y, float p0z,
                                   float p1x, float p1y, float p1z,
                                   float qx, float qy, float qz,
                                   float& outX, float& outY, float& outZ) {
    const float dx  = p1x - p0x, dy = p1y - p0y, dz = p1z - p0z;
    const float lenSq = dx * dx + dy * dy + dz * dz;

    if (lenSq < 1e-12f) {
        outX = p0x;
        outY = p0y;
        outZ = p0z;
        return;
    }

    const float t = std::clamp(
        ((qx - p0x) * dx + (qy - p0y) * dy + (qz - p0z) * dz) / lenSq,
        0.0f, 1.0f);

    outX = p0x + t * dx;
    outY = p0y + t * dy;
    outZ = p0z + t * dz;
}

void closestPointOnSegmentOut(uintptr_t outPtr,
                            float p0x, float p0y, float p0z,
                            float p1x, float p1y, float p1z,
                            float qx, float qy, float qz) {
    float* out = reinterpret_cast<float*>(outPtr);
    closestPointOnSegmentVec(p0x, p0y, p0z, p1x, p1y, p1z, qx, qy, qz,
                             out[0], out[1], out[2]);
}

emscripten::val closestPointOnSegment(float p0x, float p0y, float p0z,
                                       float p1x, float p1y, float p1z,
                                       float qx,  float qy,  float qz) {
    emscripten::val result = emscripten::val::object();
    float ox, oy, oz;
    closestPointOnSegmentVec(p0x, p0y, p0z, p1x, p1y, p1z, qx, qy, qz, ox, oy, oz);
    result.set("x", ox);
    result.set("y", oy);
    result.set("z", oz);
    return result;
}

// ── Embind Registration ───────────────────────────────────────────────────────

EMSCRIPTEN_BINDINGS(marble_physics) {
    // Audio
    emscripten::function("computeDopplerRate",     &computeDopplerRate);

    // Physics helpers
    emscripten::function("computeForceField",             &computeForceField);
    emscripten::function("computeForceFieldOut",          &computeForceFieldOut);
    emscripten::function("computeForceFieldsBatch",       &computeForceFieldsBatch);
    emscripten::function("computeSpringForce",            &computeSpringForce);
    emscripten::function("computeSpringForceOut",         &computeSpringForceOut);
    emscripten::function("closestPointOnSegment",         &closestPointOnSegment);
    emscripten::function("closestPointOnSegmentOut",      &closestPointOnSegmentOut);
}
