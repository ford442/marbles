/**
 * Ranked-run input tracks: what the player did on every fixed step, which is
 * the only thing a client submits. The server replays it in the headless sim
 * (`server/ghost-verifier.mjs`) to get the official time and to generate the
 * position ghost (`m3g1:`, replay-codec.ts) other players race against, so a
 * client can never upload a ghost that differs from its verified run.
 *
 * Share string: `m3i1:` + base64 of
 *
 *   'M3I1'  u8 version  u8 stepHz  u8 kernels (0 js, 1 wasm)  u8 len + utf8 marbleId
 *   u32 worldHash.lo  u32 worldHash.hi            (little endian)
 *   varint totalSteps  varint segmentCount
 *   segment × N:
 *     varint frames (≥ 1)
 *     u8 flags   bits 0–3 held keys (forward, back, left, right),
 *                bit 4 jump, bit 5 respawn, bit 6 yaw changed
 *     [zigzag varint yaw delta, wrapped to ±YAW_UNITS/2]  when bit 6
 *     [u8 jump charge 0–200, i.e. 1/200 steps]             when bit 4
 *
 * A segment holds `frames` identical steps. Jump and respawn are one-shot
 * events applied on a segment's first step only.
 */
import { YAW_UNITS, wrapYawUnits } from './det-trig.ts';

export const INPUT_TRACK_MAGIC = 'M3I1';
export const INPUT_TRACK_VERSION = 1;
export const INPUT_TRACK_PREFIX = 'm3i1:';
/** Ranked runs step at the headless harness rate (DEFAULT_FIXED_STEP). */
export const RUN_STEP_HZ = 60;

export const KEY_FORWARD = 1;
export const KEY_BACK = 2;
export const KEY_LEFT = 4;
export const KEY_RIGHT = 8;
const KEY_MASK = 0x0f;
const FLAG_JUMP = 0x10;
const FLAG_RESPAWN = 0x20;
const FLAG_YAW = 0x40;

/** One fixed step of player input. */
export interface StepInput {
    /** Held movement keys (KEY_* bits). */
    keys: number;
    /** Aim in yaw units (det-trig.ts). */
    yaw: number;
    /** Jump released this step with this charge (0–JUMP_CHARGE_STEPS), or -1. */
    jump: number;
    /** Manual respawn requested this step. */
    respawn: boolean;
}

export interface TrackSegment {
    frames: number;
    keys: number;
    yaw: number;
    /** Jump charge (0–JUMP_CHARGE_STEPS) on the segment's first step. */
    jump?: number;
    respawn?: true;
}

/** Which MarblePhysics kernels drove magnet / rail forces (SimKernels.backend). */
export type KernelBackend = 'js' | 'wasm';

export interface InputTrack {
    stepHz: number;
    kernels: KernelBackend;
    marbleId: string;
    /** worldFingerprint() of the world the run was recorded in (run-world.ts). */
    worldHash: readonly [number, number];
    totalSteps: number;
    segments: TrackSegment[];
}

/** Jump charge resolution: 1/200, so the 0.05 steps authored solutions use stay exact. */
export const JUMP_CHARGE_STEPS = 200;

export const NO_INPUT: Readonly<StepInput> = Object.freeze({ keys: 0, yaw: 0, jump: -1, respawn: false });

/** Jump charge 0–1 → wire byte. */
export function quantizeJumpCharge(charge: number): number {
    if (!Number.isFinite(charge)) return JUMP_CHARGE_STEPS;
    return Math.round(Math.min(Math.max(charge, 0), 1) * JUMP_CHARGE_STEPS);
}

/** Wire byte → jump charge 0–1 (what the sim applies). */
export function jumpChargeFromByte(byte: number): number {
    return Math.min(Math.max(byte, 0), JUMP_CHARGE_STEPS) / JUMP_CHARGE_STEPS;
}

/** Run-length recorder: push one StepInput per fixed step. */
export class InputTrackRecorder {
    readonly marbleId: string;
    readonly worldHash: readonly [number, number];
    readonly kernels: KernelBackend;
    segments: TrackSegment[] = [];
    totalSteps = 0;

    constructor(marbleId: string, worldHash: readonly [number, number], kernels: KernelBackend = 'js') {
        this.marbleId = marbleId;
        this.worldHash = worldHash;
        this.kernels = kernels;
    }

    push(input: StepInput): void {
        const keys = input.keys & KEY_MASK;
        const yaw = wrapYawUnits(input.yaw);
        const event = input.jump >= 0 || input.respawn;
        const last = this.segments[this.segments.length - 1];
        this.totalSteps++;
        if (last && !event && last.keys === keys && last.yaw === yaw) {
            last.frames++;
            return;
        }
        const seg: TrackSegment = { frames: 1, keys, yaw };
        if (input.jump >= 0) seg.jump = Math.min(Math.max(Math.round(input.jump), 0), JUMP_CHARGE_STEPS);
        if (input.respawn) seg.respawn = true;
        this.segments.push(seg);
    }

    toTrack(): InputTrack {
        return {
            stepHz: RUN_STEP_HZ,
            kernels: this.kernels,
            marbleId: this.marbleId,
            worldHash: this.worldHash,
            totalSteps: this.totalSteps,
            segments: this.segments.map((s) => ({ ...s })),
        };
    }
}

/** Expand a track into one StepInput per step. */
export function* trackSteps(track: Pick<InputTrack, 'segments'>): Generator<StepInput> {
    for (const seg of track.segments) {
        for (let i = 0; i < seg.frames; i++) {
            yield {
                keys: seg.keys,
                yaw: seg.yaw,
                jump: i === 0 && seg.jump !== undefined ? seg.jump : -1,
                respawn: i === 0 && seg.respawn === true,
            };
        }
    }
}

// ── Binary codec ──────────────────────────────────────────────────────────────

class ByteWriter {
    bytes: number[] = [];

    u8(v: number): void {
        this.bytes.push(v & 0xff);
    }

    u32(v: number): void {
        for (let i = 0; i < 4; i++) this.u8((v >>> (8 * i)) & 0xff);
    }

    varint(v: number): void {
        if (!Number.isInteger(v) || v < 0) throw new RangeError(`varint out of range: ${v}`);
        let n = v;
        while (n >= 0x80) {
            this.u8((n % 0x80) | 0x80);
            n = Math.floor(n / 0x80);
        }
        this.u8(n);
    }

    zigzag(v: number): void {
        this.varint(v >= 0 ? v * 2 : -v * 2 - 1);
    }
}

class ByteReader {
    readonly bytes: Uint8Array;
    offset = 0;

    constructor(bytes: Uint8Array) {
        this.bytes = bytes;
    }

    u8(): number {
        if (this.offset >= this.bytes.length) throw new RangeError('input track truncated');
        return this.bytes[this.offset++]!;
    }

    u32(): number {
        let v = 0;
        for (let i = 0; i < 4; i++) v += this.u8() * 2 ** (8 * i);
        return v >>> 0;
    }

    varint(): number {
        let result = 0;
        let scale = 1;
        for (let i = 0; i < 8; i++) {
            const b = this.u8();
            result += (b & 0x7f) * scale;
            if (b < 0x80) return result;
            scale *= 0x80;
        }
        throw new RangeError('varint too long');
    }

    zigzag(): number {
        const v = this.varint();
        return v % 2 === 0 ? v / 2 : -(v + 1) / 2;
    }
}

/** Shortest signed step from `prev` to `next` on the yaw circle. */
function yawDelta(prev: number, next: number): number {
    let d = (next - prev) % YAW_UNITS;
    if (d >= YAW_UNITS / 2) d -= YAW_UNITS;
    if (d < -YAW_UNITS / 2) d += YAW_UNITS;
    return d;
}

export function encodeInputTrack(track: InputTrack): Uint8Array {
    const w = new ByteWriter();
    for (let i = 0; i < 4; i++) w.u8(INPUT_TRACK_MAGIC.charCodeAt(i));
    w.u8(INPUT_TRACK_VERSION);
    w.u8(track.stepHz);
    w.u8(track.kernels === 'wasm' ? 1 : 0);
    const id = new TextEncoder().encode(track.marbleId);
    if (id.length > 255) throw new RangeError('marbleId too long');
    w.u8(id.length);
    for (const b of id) w.u8(b);
    w.u32(track.worldHash[0]);
    w.u32(track.worldHash[1]);
    const total = track.segments.reduce((n, s) => n + s.frames, 0);
    if (total !== track.totalSteps) throw new RangeError(`segments cover ${total} steps, totalSteps is ${track.totalSteps}`);
    w.varint(track.totalSteps);
    w.varint(track.segments.length);
    let prevYaw = 0;
    for (const seg of track.segments) {
        if (!(seg.frames >= 1)) throw new RangeError('segment frames must be ≥ 1');
        const yaw = wrapYawUnits(seg.yaw);
        let flags = seg.keys & KEY_MASK;
        if (seg.jump !== undefined) flags |= FLAG_JUMP;
        if (seg.respawn) flags |= FLAG_RESPAWN;
        if (yaw !== prevYaw) flags |= FLAG_YAW;
        w.varint(seg.frames);
        w.u8(flags);
        if (flags & FLAG_YAW) w.zigzag(yawDelta(prevYaw, yaw));
        if (seg.jump !== undefined) w.u8(seg.jump);
        prevYaw = yaw;
    }
    return Uint8Array.from(w.bytes);
}

export function decodeInputTrack(bytes: Uint8Array): InputTrack {
    const r = new ByteReader(bytes);
    const magic = String.fromCharCode(r.u8(), r.u8(), r.u8(), r.u8());
    if (magic !== INPUT_TRACK_MAGIC) throw new Error('Invalid input track magic');
    const version = r.u8();
    if (version !== INPUT_TRACK_VERSION) throw new Error(`Unsupported input track version: ${version}`);
    const stepHz = r.u8();
    const kernelByte = r.u8();
    if (kernelByte > 1) throw new RangeError(`unknown kernel backend ${kernelByte}`);
    const kernels: KernelBackend = kernelByte === 1 ? 'wasm' : 'js';
    const idLen = r.u8();
    const idBytes = new Uint8Array(idLen);
    for (let i = 0; i < idLen; i++) idBytes[i] = r.u8();
    const marbleId = new TextDecoder().decode(idBytes);
    const worldHash: [number, number] = [r.u32(), r.u32()];
    const totalSteps = r.varint();
    const count = r.varint();
    // Every segment is at least two bytes, so a count beyond that is garbage.
    if (count > bytes.length) throw new RangeError('segment count exceeds payload');
    const segments: TrackSegment[] = [];
    let prevYaw = 0;
    let covered = 0;
    for (let i = 0; i < count; i++) {
        const frames = r.varint();
        if (frames < 1) throw new RangeError('segment frames must be ≥ 1');
        const flags = r.u8();
        if (flags & 0x80) throw new RangeError('unknown segment flag');
        const yaw = flags & FLAG_YAW ? wrapYawUnits(prevYaw + r.zigzag()) : prevYaw;
        const seg: TrackSegment = { frames, keys: flags & KEY_MASK, yaw };
        if (flags & FLAG_JUMP) {
            seg.jump = r.u8();
            if (seg.jump > JUMP_CHARGE_STEPS) throw new RangeError('jump charge out of range');
        }
        if (flags & FLAG_RESPAWN) seg.respawn = true;
        segments.push(seg);
        prevYaw = yaw;
        covered += frames;
    }
    if (r.offset !== bytes.length) throw new RangeError('trailing bytes after input track');
    if (covered !== totalSteps) throw new RangeError(`segments cover ${covered} steps, header says ${totalSteps}`);
    return { stepHz, kernels, marbleId, worldHash, totalSteps, segments };
}

function toBase64(bytes: Uint8Array): string {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(s);
}

function fromBase64(b64: string): Uint8Array {
    const s = atob(b64);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
}

export function encodeInputTrackString(track: InputTrack): string {
    return INPUT_TRACK_PREFIX + toBase64(encodeInputTrack(track));
}

export function decodeInputTrackString(share: string): InputTrack {
    const trimmed = share.trim();
    if (!trimmed.startsWith(INPUT_TRACK_PREFIX)) throw new Error('Invalid input track prefix');
    return decodeInputTrack(fromBase64(trimmed.slice(INPUT_TRACK_PREFIX.length)));
}

/**
 * A map `solution` (the authored / autopilot input format, float `yawDeg`)
 * as an input track. Yaw is quantised to the nearest unit, so the track is
 * close to — not bit-identical with — `replaySolution`'s Math.sin path; it
 * must be verified on its own (the editor does that before publishing).
 */
export function trackFromSolution(
    inputs: ReadonlyArray<{ frames: number; keys?: readonly string[]; yawDeg?: number; jumpCharge?: number }>,
    marbleId: string,
    worldHash: readonly [number, number],
    kernels: KernelBackend = 'js',
): InputTrack {
    const KEY_BITS: Record<string, number> = { forward: KEY_FORWARD, back: KEY_BACK, left: KEY_LEFT, right: KEY_RIGHT };
    const segments: TrackSegment[] = [];
    let total = 0;
    for (const seg of inputs) {
        const keys = (seg.keys ?? []).reduce((bits, k) => bits | (KEY_BITS[k] ?? 0), 0);
        const yaw = wrapYawUnits(Math.round(((seg.yawDeg ?? 0) / 360) * YAW_UNITS));
        const out: TrackSegment = { frames: seg.frames, keys, yaw };
        if (seg.keys?.includes('jump')) out.jump = quantizeJumpCharge(seg.jumpCharge ?? 1);
        segments.push(out);
        total += seg.frames;
    }
    return { stepHz: RUN_STEP_HZ, kernels, marbleId, worldHash, totalSteps: total, segments };
}

/** The first `steps` steps of a track (e.g. an authored solution cut at the finish). */
export function trimTrack(track: InputTrack, steps: number): InputTrack {
    const segments: TrackSegment[] = [];
    let left = Math.max(0, Math.floor(steps));
    for (const seg of track.segments) {
        if (left <= 0) break;
        const frames = Math.min(seg.frames, left);
        segments.push({ ...seg, frames });
        left -= frames;
    }
    return { ...track, segments, totalSteps: Math.min(Math.max(0, Math.floor(steps)), track.totalSteps) };
}
