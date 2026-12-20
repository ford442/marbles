/**
 * A small two-lane FNV-1a hasher over float64 bit patterns. Used for the
 * ranked world fingerprint (run-world.ts) and `sim.hash()`; equal hashes mean
 * bit-equal inputs on every engine (it never formats or rounds a float).
 */

const scratch = new DataView(new ArrayBuffer(8));

export class Fingerprint {
    a = 0x811c9dc5;
    b = 0x01000193 ^ 0x5bd1e995;

    byte(v: number): void {
        this.a = Math.imul(this.a ^ v, 0x01000193) >>> 0;
        const b = Math.imul(this.b ^ v, 0x5bd1e995) >>> 0;
        this.b = (b ^ (b >>> 15)) >>> 0;
    }

    /** One number by its float64 bits (−0 hashes as 0). */
    num(v: number): void {
        scratch.setFloat64(0, Object.is(v, -0) ? 0 : v, true);
        for (let i = 0; i < 8; i++) this.byte(scratch.getUint8(i));
    }

    /** Length, then every element (float32 vertices / uint32 indices widen exactly to float64). */
    floats(values: ArrayLike<number>): void {
        this.num(values.length);
        for (let i = 0; i < values.length; i++) this.num(values[i] as number);
    }

    vec(v: { x: number; y: number; z: number }): void {
        this.num(v.x);
        this.num(v.y);
        this.num(v.z);
    }

    quat(q: { x: number; y: number; z: number; w: number }): void {
        this.num(q.x);
        this.num(q.y);
        this.num(q.z);
        this.num(q.w);
    }

    /** UTF-16 code units of `s`, length first. */
    str(s: string): void {
        this.num(s.length);
        for (let i = 0; i < s.length; i++) this.num(s.charCodeAt(i));
    }

    pair(): [number, number] {
        return [this.a, this.b];
    }

    hex(): string {
        return this.a.toString(16).padStart(8, '0') + this.b.toString(16).padStart(8, '0');
    }
}
