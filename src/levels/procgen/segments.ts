/**
 * Segment emitters: each takes the cursor a course has reached and returns
 * plain v2 zone objects, the autopilot waypoints through them, and the
 * cursor where the next segment starts. Pure functions of `(spec, cursor,
 * width)`; geometry is laid out with `+ − × ÷ sqrt` and the table-free
 * `sinCosDeg`, then rounded to 1 cm, so Node and browsers agree to the byte.
 */
import { createRng, type Rng } from './rng.ts';
import { r2, sinCosDeg } from './trig.ts';
import {
    MAX_SLOPE, MIN_LANDING, TAKEOFF_LEAD, TIER, emptyFacts, maxGap, tierValue, type SegmentFacts,
} from './constraints.ts';
import type { Course, Cursor, Emitted, Footprint, GenZone, RouteLeg, SegmentSpec, Vec3 } from './types.ts';

export interface Palette {
    name: string;
    environment: 'default' | 'space_nebula' | 'ice' | 'volcanic' | 'neon_city' | 'underwater';
    background: [number, number, number, number];
    night: boolean;
    track: [number, number, number];
    trackAlt: [number, number, number];
    wall: [number, number, number];
    hazard: [number, number, number];
    accent: [number, number, number];
}

export const PALETTES: readonly Palette[] = [
    {
        name: 'Neon Grid', environment: 'neon_city', background: [0.02, 0.0, 0.06, 1], night: true,
        track: [0.08, 0.1, 0.22], trackAlt: [0.1, 0.2, 0.4], wall: [0.0, 0.7, 1.0], hazard: [1.0, 0.1, 0.6], accent: [0.0, 1.0, 0.8],
    },
    {
        name: 'Nebula', environment: 'space_nebula', background: [0.02, 0.0, 0.08, 1], night: true,
        track: [0.12, 0.08, 0.25], trackAlt: [0.2, 0.12, 0.4], wall: [0.7, 0.2, 1.0], hazard: [1.0, 0.5, 0.1], accent: [0.3, 0.9, 1.0],
    },
    {
        name: 'Glacier', environment: 'ice', background: [0.55, 0.75, 0.95, 1], night: false,
        track: [0.55, 0.7, 0.85], trackAlt: [0.4, 0.6, 0.8], wall: [0.85, 0.95, 1.0], hazard: [0.9, 0.2, 0.2], accent: [0.2, 0.5, 1.0],
    },
    {
        name: 'Ember', environment: 'volcanic', background: [0.1, 0.02, 0.0, 1], night: true,
        track: [0.25, 0.1, 0.06], trackAlt: [0.4, 0.18, 0.08], wall: [1.0, 0.45, 0.1], hazard: [1.0, 0.1, 0.05], accent: [1.0, 0.8, 0.2],
    },
];

export function palette(course: Pick<Course, 'palette'>): Palette {
    return PALETTES[course.palette % PALETTES.length] as Palette;
}

/** Everything an emitter appends to while it lays out a segment. */
interface Ctx {
    rng: Rng;
    tier: number;
    /** Track width. */
    W: number;
    cruise: number;
    pal: Palette;
    zones: GenZone[];
    footprints: Footprint[];
    route: RouteLeg[];
    facts: SegmentFacts;
}

const TRACK_THICKNESS = 1;
/** Pieces overlap their neighbour by this much so seams have no gap. */
const SEAM = 0.3;
const WALL_H = 1;
const WALL_T = 0.4;

function dirOf(yaw: number): { dx: number; dz: number; lx: number; lz: number } {
    const { sin, cos } = sinCosDeg(yaw);
    return { dx: sin, dz: cos, lx: cos, lz: -sin };
}

/** The point `f` ahead of and `s` to the side (+ = right-hand `l`) of the cursor, at height `dy` above it. */
function along(c: Cursor, f: number, s = 0, dy = 0): Vec3 {
    const d = dirOf(c.yaw);
    return [r2(c.x + d.dx * f + d.lx * s), r2(c.y + dy), r2(c.z + d.dz * f + d.lz * s)];
}

function cursorAt(p: Vec3, yaw: number): Cursor {
    return { x: p[0], y: p[1], z: p[2], yaw };
}

function color(c: readonly number[]): number[] {
    return c.map((v) => r2(v));
}

/** Unit direction and horizontal length of the span a→b. */
function span(a: Vec3, b: Vec3): { dx: number; dz: number; len: number } {
    const ex = b[0] - a[0];
    const ez = b[2] - a[2];
    const len = Math.sqrt(ex * ex + ez * ez);
    return { dx: len > 0 ? ex / len : 0, dz: len > 0 ? ez / len : 1, len };
}

function addFootprint(ctx: Ctx, a: Vec3, b: Vec3, width: number): void {
    const s = span(a, b);
    // Shrink the ends a little so abutting pieces of neighbouring segments never count as overlapping.
    const hl = Math.max(s.len / 2 - 1, 0.1);
    ctx.footprints.push({
        cx: (a[0] + b[0]) / 2, cz: (a[2] + b[2]) / 2, dx: s.dx, dz: s.dz, hl, hw: width / 2,
        y0: Math.min(a[1], b[1]), y1: Math.max(a[1], b[1]),
    });
}

/** A ramp-primitive slab whose top surface runs a→b (b extended by `ext` for a gap-free seam). */
function slab(ctx: Ctx, a: Vec3, b: Vec3, width: number, opts: { color?: readonly number[]; material?: string; ext?: number } = {}): void {
    const ext = opts.ext ?? SEAM;
    const ex = b[0] - a[0];
    const ey = b[1] - a[1];
    const ez = b[2] - a[2];
    const len = Math.sqrt(ex * ex + ey * ey + ez * ez);
    const to: Vec3 = len > 0
        ? [r2(b[0] + (ex / len) * ext), r2(b[1] + (ey / len) * ext), r2(b[2] + (ez / len) * ext)]
        : b;
    ctx.zones.push({
        type: 'ramp', from: a, to, width: r2(width), thickness: TRACK_THICKNESS,
        material: 'concrete', color: color(opts.color ?? ctx.pal.track),
        ...(opts.material ? { material: opts.material } : {}),
    });
    const s = span(a, b);
    if (s.len > 0) ctx.facts.slopes.push(Math.abs(ey) / s.len);
    addFootprint(ctx, a, b, width);
}

/** Side kerbs along a slab: ramp-primitive walls standing on the track's top surface. */
function walls(ctx: Ctx, c: Cursor, f0: number, f1: number, y0: number, y1: number, width = ctx.W): void {
    for (const side of [-1, 1]) {
        const off = side * (width / 2 + WALL_T / 2);
        const a = along(c, f0, off, y0 - c.y + WALL_H);
        const b = along(c, f1, off, y1 - c.y + WALL_H);
        ctx.zones.push({
            type: 'ramp', from: a, to: b, width: WALL_T, thickness: WALL_H,
            material: 'concrete', color: color(ctx.pal.wall),
        });
    }
}

/** Rotate `v` by yaw (about Y), then pitch (about local X), then roll (about local Z): the engine's named-axis order. */
function rotate(v: Vec3, yaw: number, pitch: number, roll: number): Vec3 {
    const y = sinCosDeg(yaw);
    const p = sinCosDeg(pitch);
    const r = sinCosDeg(roll);
    // Rz
    const x1 = v[0] * r.cos - v[1] * r.sin;
    const y1 = v[0] * r.sin + v[1] * r.cos;
    const z1 = v[2];
    // Rx
    const x2 = x1;
    const y2 = y1 * p.cos - z1 * p.sin;
    const z2 = y1 * p.sin + z1 * p.cos;
    // Ry
    return [x2 * y.cos + z2 * y.sin, y2, -x2 * y.sin + z2 * y.cos];
}

/**
 * A box placed relative to a frame whose origin is `top` (the centre of a
 * surface) and whose axes are yaw/pitch/roll-rotated: `local` is the box
 * centre in that frame.
 */
function framedBox(ctx: Ctx, top: Vec3, yaw: number, pitch: number, roll: number, local: Vec3, size: Vec3, col: readonly number[], material = 'concrete'): void {
    const o = rotate(local, yaw, pitch, roll);
    ctx.zones.push({
        type: 'box', pos: [r2(top[0] + o[0]), r2(top[1] + o[1]), r2(top[2] + o[2])],
        size: [r2(size[0]), r2(size[1]), r2(size[2])],
        rot: { yawDeg: r2(yaw), ...(pitch ? { pitchDeg: r2(pitch) } : {}), ...(roll ? { rollDeg: r2(roll) } : {}) },
        material, color: color(col),
    });
}

function leg(ctx: Ctx, p: Vec3 | [number, number], extra: Partial<Omit<RouteLeg, 'at'>> = {}): void {
    const at: [number, number] = p.length === 3 ? [p[0], p[2]] : [p[0], p[1]];
    ctx.route.push({ at, speed: ctx.cruise, ...extra });
}

type Emit = (ctx: Ctx, c: Cursor) => Cursor;

// ── straight ────────────────────────────────────────────────────────────────
const straight: Emit = (ctx, c) => {
    const { rng, tier } = ctx;
    const len = r2(rng.range(14, 24));
    // 55% flat, otherwise a gentle descent up to the tier's ceiling (rare short climb).
    const roll = rng.next();
    const ratio = roll < 0.55 ? 0
        : roll < 0.9 ? rng.range(0.03, Math.min(tierValue(TIER.maxDown, tier), MAX_SLOPE))
            : -rng.range(0.03, 0.08);
    const end = along(c, len, 0, -len * ratio);
    end[1] = r2(end[1]);
    slab(ctx, [c.x, c.y, c.z], end, ctx.W);
    if (tier <= 2) walls(ctx, c, 0, len, c.y, end[1]);
    leg(ctx, end);
    return cursorAt(end, c.yaw);
};

// ── banked turn ────────────────────────────────────────────────────────────
const turn: Emit = (ctx, c) => {
    const { rng, tier, W } = ctx;
    const angles = [[30, 45], [45, 60], [60, 90], [90, 120], [90, 120, 150]][Math.min(tier, 5) - 1] as number[];
    const total = rng.pick(angles);
    const sign = rng.chance(0.5) ? 1 : -1;
    const step = 15;
    const n = total / step;
    const radius = r2(Math.max(8, W * rng.range(1.2, 1.6)));
    const chord = 2 * radius * sinCosDeg(step / 2).sin;
    const half = sinCosDeg(step / 2);
    const bank = tierValue(TIER.bank, tier);
    const ext = (W / 2) * (half.sin / half.cos) + 0.15;
    let p: Vec3 = [c.x, c.y, c.z];
    for (let i = 0; i < n; i++) {
        const mid = c.yaw + sign * (i + 0.5) * step;
        const d = dirOf(mid);
        const q: Vec3 = [r2(p[0] + d.dx * chord), p[1], r2(p[2] + d.dz * chord)];
        const top: Vec3 = [r2((p[0] + q[0]) / 2), p[1], r2((p[2] + q[2]) / 2)];
        const roll = -sign * bank;
        const len = chord + 2 * ext;
        framedBox(ctx, top, mid, 0, roll, [0, -TRACK_THICKNESS / 2, 0], [W, TRACK_THICKNESS, len], ctx.pal.track);
        for (const side of [-1, 1]) {
            framedBox(ctx, top, mid, 0, roll, [side * (W / 2 + WALL_T / 2), WALL_H / 2, 0], [WALL_T, WALL_H, len], ctx.pal.wall);
        }
        addFootprint(ctx, p, q, W);
        ctx.facts.slopes.push(0);
        p = q;
        // One waypoint per chord end keeps the autopilot on the arc.
        leg(ctx, q, { speed: Math.min(ctx.cruise, 6.5), radius: 2 });
    }
    return cursorAt(p, (((c.yaw + sign * total) % 360) + 360) % 360);
};

// ── drop ────────────────────────────────────────────────────────────────────
const drop: Emit = (ctx, c) => {
    const { rng, tier } = ctx;
    const h = r2(rng.range(Math.max(1, tierValue(TIER.drop, tier) - 1), tierValue(TIER.drop, tier)));
    const run = r2(rng.range(8, 12));
    const edge = along(c, run);
    slab(ctx, [c.x, c.y, c.z], edge, ctx.W);
    const landLen = r2(Math.max(MIN_LANDING + 4, 10 + h * 2.5));
    const lowStart: Vec3 = [edge[0], r2(edge[1] - h), edge[2]];
    const lowEnd = along(cursorAt(lowStart, c.yaw), landLen);
    slab(ctx, lowStart, lowEnd, ctx.W);
    ctx.facts.landings.push(landLen);
    leg(ctx, edge, { radius: 1.5 });
    leg(ctx, along(cursorAt(lowStart, c.yaw), landLen * 0.6), { speed: Math.min(ctx.cruise, 6) });
    leg(ctx, lowEnd);
    return cursorAt(lowEnd, c.yaw);
};

// ── half-pipe ───────────────────────────────────────────────────────────────
const halfpipe: Emit = (ctx, c) => {
    const { rng, tier, W } = ctx;
    const len = r2(rng.range(14, 22));
    const theta = tierValue(TIER.pipeAngle, tier);
    const { sin, cos } = sinCosDeg(theta);
    const floor = r2(W * 0.4);
    const sideW = r2((W - floor) / (2 * cos));
    const end = along(c, len);
    const mid = along(c, len / 2);
    // Floor: flat slab down the middle.
    ctx.zones.push({
        type: 'ramp', from: [c.x, c.y, c.z], to: along(c, len + SEAM), width: floor, thickness: TRACK_THICKNESS,
        material: 'concrete', color: color(ctx.pal.trackAlt),
    });
    // Sides: slabs rolled up by theta, inner edge flush with the floor edge.
    for (const side of [-1, 1]) {
        const centre = along(c, len / 2, side * (floor / 2 + (sideW / 2) * cos), (sideW / 2) * sin);
        framedBox(ctx, centre, c.yaw, 0, side * theta, [0, -TRACK_THICKNESS / 2, 0], [sideW, TRACK_THICKNESS, len + 2 * SEAM], ctx.pal.track);
    }
    ctx.facts.slopes.push(0);
    addFootprint(ctx, [c.x, c.y, c.z], end, W);
    leg(ctx, mid, { radius: 3 });
    leg(ctx, end);
    return cursorAt(end, c.yaw);
};

// ── jump gap ────────────────────────────────────────────────────────────────
const gap: Emit = (ctx, c) => {
    const { rng, tier } = ctx;
    const dy = r2(rng.pick([-1.5, -1, -0.5, 0, 0, 0.5].map((v) => (tier <= 1 ? Math.min(v, 0) : v))));
    const limit = Math.min(tierValue(TIER.gap, tier), maxGap(dy));
    const g = r2(rng.range(Math.max(2, limit * 0.6), limit));
    const approach = r2(rng.range(9, 12));
    const lip = along(c, approach);
    slab(ctx, [c.x, c.y, c.z], lip, ctx.W);
    const landStart = along(cursorAt(lip, c.yaw), g, 0, dy);
    const landLen = r2(rng.range(MIN_LANDING + 2, MIN_LANDING + 8));
    const landEnd = along(cursorAt(landStart, c.yaw), landLen);
    slab(ctx, landStart, landEnd, ctx.W, { color: ctx.pal.trackAlt });
    ctx.facts.gaps.push({ gap: g, dy });
    ctx.facts.landings.push(landLen);
    // Jump 1.4 m before the lip: arrival radius = TAKEOFF_LEAD.
    leg(ctx, lip, { speed: Math.min(ctx.cruise, 7), jump: 1, radius: TAKEOFF_LEAD });
    leg(ctx, along(cursorAt(landStart, c.yaw), Math.min(landLen * 0.5, 5)), { speed: Math.min(ctx.cruise, 6), radius: 2.5 });
    leg(ctx, landEnd);
    return cursorAt(landEnd, c.yaw);
};

// ── rail across a chasm ────────────────────────────────────────────────────
const rail: Emit = (ctx, c) => {
    const { rng, tier } = ctx;
    const chasm = r2(rng.range(tierValue(TIER.chasm, tier) - 2, tierValue(TIER.chasm, tier)));
    const dy = r2(-rng.range(0.5, 1.5));
    const approach = r2(rng.range(8, 11));
    const lip = along(c, approach);
    slab(ctx, [c.x, c.y, c.z], lip, ctx.W);
    const landStart = along(cursorAt(lip, c.yaw), chasm, 0, dy);
    const landLen = r2(rng.range(MIN_LANDING + 2, MIN_LANDING + 6));
    const landEnd = along(cursorAt(landStart, c.yaw), landLen);
    slab(ctx, landStart, landEnd, ctx.W, { color: ctx.pal.trackAlt });
    ctx.facts.landings.push(landLen);
    // The marble's centre rides 0.5 m above the surface; the rail starts and ends on solid ground.
    const lead = 3;
    const start = along(cursorAt(lip, c.yaw), -lead, 0, 0.5);
    const finish = along(cursorAt(landStart, c.yaw), lead, 0, 0.5);
    ctx.zones.push({
        type: 'rail', path: [start, finish], radius: 1.2, speed: 8, drive: 30, color: color(ctx.pal.accent),
    });
    leg(ctx, start, { speed: Math.min(ctx.cruise, 6.5), radius: 1.2 });
    leg(ctx, finish, { speed: 8, radius: 1.5 });
    leg(ctx, landEnd);
    return cursorAt(landEnd, c.yaw);
};

// ── magnet lift ─────────────────────────────────────────────────────────────
const magnet: Emit = (ctx, c) => {
    const { rng, tier } = ctx;
    const h = r2(rng.range(tierValue(TIER.lift, tier) - 0.5, tierValue(TIER.lift, tier)));
    const approach = r2(rng.range(8, 11));
    const lip = along(c, approach);
    slab(ctx, [c.x, c.y, c.z], lip, ctx.W);
    const pit = 5;
    const upStart = along(cursorAt(lip, c.yaw), pit, 0, h);
    const upLen = r2(rng.range(MIN_LANDING + 2, MIN_LANDING + 6));
    const upEnd = along(cursorAt(upStart, c.yaw), upLen);
    slab(ctx, upStart, upEnd, ctx.W, { color: ctx.pal.trackAlt });
    ctx.facts.landings.push(upLen);
    const core = along(cursorAt(lip, c.yaw), pit / 2, 0, -1);
    ctx.zones.push({
        type: 'magnet', pos: core, strength: -MAGNET_LIFT.strength, radius: MAGNET_LIFT.radius, falloff: MAGNET_LIFT.falloff,
        minDist: MAGNET_LIFT.minDist, size: [1, 1, 1], color: color(ctx.pal.hazard),
    });
    leg(ctx, lip, { speed: Math.min(ctx.cruise, 6.5), radius: 1.5 });
    leg(ctx, upStart, { speed: Math.min(ctx.cruise, 6.5), radius: 1.5 });
    leg(ctx, upEnd);
    return cursorAt(upEnd, c.yaw);
};

/** Repulsor "fountain" tuning for the magnet lift (tuned against the autopilot). */
export const MAGNET_LIFT = { strength: 70, radius: 9, falloff: 1.5, minDist: 1.5 };

// ── mover gauntlet ──────────────────────────────────────────────────────────
const gauntlet: Emit = (ctx, c) => {
    const { rng, tier, W } = ctx;
    const n = tierValue(TIER.movers, tier);
    const spacing = 7;
    const lead = 8;
    const len = lead + n * spacing + 4;
    const end = along(c, len);
    slab(ctx, [c.x, c.y, c.z], end, W);
    walls(ctx, c, 0, len, c.y, end[1]);
    const corridor = r2(Math.max(2.4, W * tierValue(TIER.corridor, tier)));
    ctx.facts.corridors.push(corridor);
    const blocked = r2(W - corridor);
    const period = tierValue(TIER.moverPeriod, tier);
    let side = rng.chance(0.5) ? 1 : -1;
    const hw = W / 2;
    const moverW = r2(Math.max(1.5, blocked * 0.5));
    leg(ctx, along(c, lead - 2), { radius: 2 });
    for (let i = 0; i < n; i++) {
        const f = lead + i * spacing + spacing / 2;
        // The mover owns the `side` half; the free corridor is on the other.
        const near = side * (hw - moverW / 2);
        const far = side * (hw - blocked + moverW / 2);
        ctx.zones.push({
            type: 'mover', size: [moverW, 1.4, 1.2],
            path: [along(c, f, near, 0.75), along(c, f, far, 0.75)],
            period: r2(period + rng.range(-0.3, 0.3)), phase: r2(rng.next()),
            color: color(ctx.pal.hazard),
        });
        const lane = -side * (hw - corridor / 2);
        leg(ctx, along(c, f - 1.5, lane), { speed: Math.min(ctx.cruise, 6), radius: 1.2 });
        leg(ctx, along(c, f + 1.5, lane), { speed: Math.min(ctx.cruise, 6), radius: 1.2 });
        side = -side;
    }
    leg(ctx, end);
    return cursorAt(end, c.yaw);
};

// ── branch / merge ──────────────────────────────────────────────────────────
const branch: Emit = (ctx, c) => {
    const { rng, tier, W } = ctx;
    const laneW = r2(Math.max(4, W * 0.5));
    const sep = 1.5;
    const laneOff = r2(laneW / 2 + sep / 2);
    const junctionW = r2(Math.max(W, 2 * laneW + sep + 1));
    const junction = 6;
    const laneLen = r2(rng.range(22, 28));
    const safeSide = rng.chance(0.5) ? 1 : -1;
    const startPoint: Vec3 = [c.x, c.y, c.z];
    const split = along(c, junction);
    slab(ctx, startPoint, split, junctionW);
    const laneStart = cursorAt(split, c.yaw);
    // Safe lane: a plain slab. Risky lane: a boost pad then a jump gap (faster, but must be jumped).
    const safeA = along(laneStart, 0, safeSide * laneOff);
    const safeB = along(laneStart, laneLen, safeSide * laneOff);
    slab(ctx, safeA, safeB, laneW, { color: ctx.pal.trackAlt });
    const g = r2(Math.min(tierValue(TIER.gap, tier), maxGap(0)) * 0.7);
    const preLen = 8;
    const postLen = r2(laneLen - preLen - g);
    const riskA = along(laneStart, 0, -safeSide * laneOff);
    const riskLip = along(laneStart, preLen, -safeSide * laneOff);
    const riskLand = along(laneStart, preLen + g, -safeSide * laneOff);
    const riskB = along(laneStart, laneLen, -safeSide * laneOff);
    slab(ctx, riskA, riskLip, laneW);
    slab(ctx, riskLand, riskB, laneW);
    ctx.facts.gaps.push({ gap: g, dy: 0 });
    ctx.facts.landings.push(postLen);
    ctx.zones.push({
        type: 'boost_pad', pos: along(laneStart, 2.5, -safeSide * laneOff), size: [laneW - 1, 0.1, 2.5],
        rot: { yawDeg: r2(c.yaw) }, strength: 6, color: color(ctx.pal.accent),
    });
    const laneEnd = along(laneStart, laneLen);
    const merge = along(laneStart, laneLen + junction);
    slab(ctx, laneEnd, merge, junctionW);
    // Primary route: the safe lane.
    leg(ctx, along(laneStart, -1), { radius: 2 });
    leg(ctx, safeA, { radius: 1.5 });
    leg(ctx, along(laneStart, laneLen * 0.5, safeSide * laneOff), { radius: 1.5 });
    leg(ctx, safeB, { radius: 1.5 });
    leg(ctx, merge);
    // Alternative: the risky lane (validated too, so the shortcut is never a trap).
    const alt: RouteLeg[] = [];
    const push = (p: Vec3, extra: Partial<Omit<RouteLeg, 'at'>> = {}): void => {
        alt.push({ at: [p[0], p[2]], speed: ctx.cruise, ...extra });
    };
    push(along(laneStart, -1), { radius: 2 });
    push(riskA, { radius: 1.5 });
    push(riskLip, { speed: Math.min(ctx.cruise, 7), jump: 1, radius: TAKEOFF_LEAD });
    push(along(cursorAt(riskLand, c.yaw), Math.min(postLen * 0.5, 4)), { speed: Math.min(ctx.cruise, 6), radius: 2 });
    push(riskB, { radius: 1.5 });
    push(merge);
    branchAlt.set(ctx, alt);
    return cursorAt(merge, c.yaw);
};

/** Per-emission side channel for the branch's alternative route (kept off `Ctx` so the shape stays flat). */
const branchAlt = new WeakMap<Ctx, RouteLeg[]>();

const EMITTERS: Record<SegmentSpec['kind'], Emit> = {
    straight, turn, drop, halfpipe, gap, rail, magnet, gauntlet, branch,
};

/** Lay one segment out from `entry`. */
export function emitSegment(spec: SegmentSpec, entry: Cursor, course: Pick<Course, 'width' | 'cruise' | 'palette'>): Emitted {
    const ctx: Ctx = {
        rng: createRng(`seg/${spec.seed}`),
        tier: spec.tier,
        W: course.width,
        cruise: course.cruise,
        pal: palette(course),
        zones: [],
        footprints: [],
        route: [],
        facts: emptyFacts(),
    };
    const exit = EMITTERS[spec.kind](ctx, entry);
    const alt = branchAlt.get(ctx);
    return { exit, zones: ctx.zones, footprints: ctx.footprints, route: ctx.route, ...(alt ? { alt } : {}), facts: ctx.facts };
}
