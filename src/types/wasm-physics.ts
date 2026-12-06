import type { Vec3 } from './geometry.js';

/** Scalar or batch physics helpers exposed by wasm-bridge (WASM or JS fallback). */
export interface MarblePhysicsApi {
    computeDopplerRate(
        vx: number,
        vy: number,
        vz: number,
        camX: number,
        camY: number,
        camZ: number,
        marbleX: number,
        marbleY: number,
        marbleZ: number,
        speedOfSound: number,
        maxShift: number,
    ): number;
    computeForceField(
        fieldX: number,
        fieldY: number,
        fieldZ: number,
        marbleX: number,
        marbleY: number,
        marbleZ: number,
        strength: number,
        falloffExp: number,
        minDist: number,
        maxDist: number,
        softening?: number,
    ): Vec3;
    computeForceFieldInto(
        out: Float32Array | number[],
        fieldX: number,
        fieldY: number,
        fieldZ: number,
        marbleX: number,
        marbleY: number,
        marbleZ: number,
        strength: number,
        falloffExp: number,
        minDist: number,
        maxDist: number,
        softening?: number,
    ): void;
    computeForceFieldsBatch(
        positions: Float32Array,
        strengths: Float32Array,
        out: Float32Array,
        count: number,
        fieldX: number,
        fieldY: number,
        fieldZ: number,
        falloffExp: number,
        minDist: number,
        maxDist: number,
        softening?: number,
    ): void;
    computeSpringForce(
        marbleX: number,
        marbleY: number,
        marbleZ: number,
        anchorX: number,
        anchorY: number,
        anchorZ: number,
        restLength: number,
        stiffness: number,
        damping: number,
        velX: number,
        velY: number,
        velZ: number,
    ): Vec3;
    computeSpringForceInto(
        out: Float32Array | number[],
        marbleX: number,
        marbleY: number,
        marbleZ: number,
        anchorX: number,
        anchorY: number,
        anchorZ: number,
        restLength: number,
        stiffness: number,
        damping: number,
        velX: number,
        velY: number,
        velZ: number,
    ): void;
    closestPointOnSegment(
        p0x: number,
        p0y: number,
        p0z: number,
        p1x: number,
        p1y: number,
        p1z: number,
        qx: number,
        qy: number,
        qz: number,
    ): Vec3;
}

/** Emscripten module surface used by WasmBatchRunner. */
export interface MarblePhysicsWasmModule {
    _malloc(bytes: number): number;
    _free(ptr: number): void;
    HEAPF32: Float32Array;
    computeForceFieldsBatch(
        positionsPtr: number,
        strengthsPtr: number,
        forcesPtr: number,
        count: number,
        fieldX: number,
        fieldY: number,
        fieldZ: number,
        falloffExp: number,
        minDist: number,
        maxDist: number,
        softening: number,
    ): void;
    computeForceFieldOut(
        outPtr: number,
        fieldX: number,
        fieldY: number,
        fieldZ: number,
        marbleX: number,
        marbleY: number,
        marbleZ: number,
        strength: number,
        falloffExp: number,
        minDist: number,
        maxDist: number,
        softening: number,
    ): void;
    computeSpringForceOut(
        outPtr: number,
        marbleX: number,
        marbleY: number,
        marbleZ: number,
        anchorX: number,
        anchorY: number,
        anchorZ: number,
        restLength: number,
        stiffness: number,
        damping: number,
        velX: number,
        velY: number,
        velZ: number,
    ): void;
    closestPointOnSegmentOut(
        outPtr: number,
        p0x: number,
        p0y: number,
        p0z: number,
        p1x: number,
        p1y: number,
        p1z: number,
        qx: number,
        qy: number,
        qz: number,
    ): void;
    computeDopplerRate(
        vx: number,
        vy: number,
        vz: number,
        camX: number,
        camY: number,
        camZ: number,
        marbleX: number,
        marbleY: number,
        marbleZ: number,
        speedOfSound: number,
        maxShift: number,
    ): number;
    computeForceField(
        fieldX: number,
        fieldY: number,
        fieldZ: number,
        marbleX: number,
        marbleY: number,
        marbleZ: number,
        strength: number,
        falloffExp: number,
        minDist: number,
        maxDist: number,
        softening: number,
    ): Vec3;
    computeSpringForce(
        marbleX: number,
        marbleY: number,
        marbleZ: number,
        anchorX: number,
        anchorY: number,
        anchorZ: number,
        restLength: number,
        stiffness: number,
        damping: number,
        velX: number,
        velY: number,
        velZ: number,
    ): Vec3;
    closestPointOnSegment(
        p0x: number,
        p0y: number,
        p0z: number,
        p1x: number,
        p1y: number,
        p1z: number,
        qx: number,
        qy: number,
        qz: number,
    ): Vec3;
}
