/**
 * Course layout: walk the segment specs with a cursor, reject (re-seed) a
 * segment that would run into earlier track, raise the whole course clear of
 * the kill plane, and assemble a plain v2 map (no new runtime code paths).
 */
import type { MapDefinition } from '../../types/map.ts';
import { deriveSeed } from './rng.ts';
import { r2, sinCosDeg } from './trig.ts';
import { constraintProblems } from './constraints.ts';
import { PALETTES, emitSegment, palette } from './segments.ts';
import type {
    Course, Cursor, Emitted, Footprint, GenZone, LaidOutCourse, LaidOutSegment, RouteLeg, RouteVariant, SegmentSpec, Vec3,
} from './types.ts';

/** The track must stay this far above the kill plane (y = -20) after the shift. */
const FLOOR_Y = -6;
/** Vertical clearance needed for one piece to pass over another. */
const OVERPASS = 5.5;
/** How many re-seeds a colliding segment gets before it is replaced by a straight. */
const RESEED_ATTEMPTS = 8;
const START_LEN = 12;
const FINISH_LEN = 14;
const DIFFICULTY_NAME = ['easy', 'medium', 'hard', 'expert', 'extreme'] as const;

function overlaps(a: Footprint, b: Footprint, margin: number): boolean {
    if (Math.max(a.y0 - b.y1, b.y0 - a.y1) >= OVERPASS) return false;
    const axes: Array<[number, number]> = [[a.dx, a.dz], [-a.dz, a.dx], [b.dx, b.dz], [-b.dz, b.dx]];
    for (const [ax, az] of axes) {
        const centre = Math.abs((b.cx - a.cx) * ax + (b.cz - a.cz) * az);
        const ra = a.hl * Math.abs(a.dx * ax + a.dz * az) + (a.hw + margin) * Math.abs(-a.dz * ax + a.dx * az);
        const rb = b.hl * Math.abs(b.dx * ax + b.dz * az) + (b.hw + margin) * Math.abs(-b.dz * ax + b.dx * az);
        if (centre > ra + rb) return false;
    }
    return true;
}

function collides(fresh: Footprint[], placed: Array<{ fps: Footprint[]; segment: number }>, index: number, entry: Cursor): boolean {
    for (const { fps, segment } of placed) {
        for (const old of fps) {
            // The previous segment abuts this one: ignore its pieces near the joint.
            const ox = old.cx - entry.x;
            const oz = old.cz - entry.z;
            if (segment === index - 1 && ox * ox + oz * oz < 14 * 14) continue;
            for (const f of fresh) if (overlaps(old, f, 1)) return true;
        }
    }
    return false;
}

/** Lay out every segment. Pure: the same course always yields the same pieces. */
export function layoutSegments(course: Course): { segments: LaidOutSegment[]; start: Emitted; finish: Emitted } {
    const origin: Cursor = { x: 0, y: 0, z: 0, yaw: 0 };
    // The start pad runs from z = -START_LEN to the origin.
    const startPad = padSlab(course, { x: 0, y: 0, z: -START_LEN, yaw: 0 }, START_LEN);
    const placed: Array<{ fps: Footprint[]; segment: number }> = [{ fps: startPad.footprints, segment: -1 }];
    const segments: LaidOutSegment[] = [];
    let cursor = origin;
    course.segments.forEach((spec, index) => {
        let used: SegmentSpec = spec;
        let out = emitSegment(used, cursor, course);
        for (let attempt = 1; attempt <= RESEED_ATTEMPTS && collides(out.footprints, placed, index, cursor); attempt++) {
            // Re-seed (turn direction, lengths…); the last resort is a plain straight.
            used = attempt < RESEED_ATTEMPTS ? { ...spec, seed: deriveSeed(spec.seed, `r${attempt}`) } : { kind: 'straight', seed: spec.seed, tier: 1 };
            out = emitSegment(used, cursor, course);
        }
        placed.push({ fps: out.footprints, segment: index });
        segments.push({ ...out, index, spec: used, entry: cursor });
        cursor = out.exit;
    });
    const finish = padSlab(course, cursor, FINISH_LEN);
    return { segments, start: startPad, finish };
}

/** A flat pad (start or finish) of `len` metres ahead of `c`, with kerbs. */
function padSlab(course: Course, c: Cursor, len: number): Emitted {
    const pal = palette(course);
    const far: Vec3 = alongFlat(c, len);
    const zones: GenZone[] = [
        {
            type: 'ramp', from: [c.x, c.y, c.z], to: alongFlat(c, len + 0.3), width: r2(course.width), thickness: 1,
            material: 'concrete', color: pal.trackAlt.map((v) => r2(v)),
        },
    ];
    const s = Math.sqrt((far[0] - c.x) * (far[0] - c.x) + (far[2] - c.z) * (far[2] - c.z));
    const dx = (far[0] - c.x) / s;
    const dz = (far[2] - c.z) / s;
    return {
        exit: { x: far[0], y: far[1], z: far[2], yaw: c.yaw },
        facts: { slopes: [0], gaps: [], landings: [], corridors: [] },
        zones,
        footprints: [{ cx: (c.x + far[0]) / 2, cz: (c.z + far[2]) / 2, dx, dz, hl: Math.max(s / 2 - 1, 0.1), hw: course.width / 2, y0: c.y, y1: c.y }],
        route: [],
    };
}

function alongFlat(c: Cursor, f: number): Vec3 {
    const { sin, cos } = sinCosDeg(c.yaw);
    return [r2(c.x + sin * f), r2(c.y), r2(c.z + cos * f)];
}

// ── geometry post-processing ───────────────────────────────────────────────

type Box = { min: Vec3; max: Vec3 };

function grow(b: Box, p: Vec3, r: number): void {
    for (let i = 0; i < 3; i++) {
        b.min[i] = Math.min(b.min[i] as number, (p[i] as number) - r);
        b.max[i] = Math.max(b.max[i] as number, (p[i] as number) + r);
    }
}

/** A conservative AABB for any zone the generator emits. */
function extend(b: Box, z: GenZone): void {
    const v = (k: string): Vec3 | undefined => z[k] as Vec3 | undefined;
    const size = v('size');
    const half = size ? Math.sqrt(size[0] * size[0] + size[1] * size[1] + size[2] * size[2]) / 2 : 0;
    switch (z.type) {
        case 'box': grow(b, v('pos') as Vec3, half); break;
        case 'ramp': {
            const hw = (z.width as number) / 2;
            const th = z.thickness as number;
            const r = Math.sqrt(hw * hw + th * th) + 0.5;
            grow(b, v('from') as Vec3, r);
            grow(b, v('to') as Vec3, r);
            break;
        }
        case 'mover': for (const p of z.path as Vec3[]) grow(b, p, half); break;
        case 'rail': for (const p of z.path as Vec3[]) grow(b, p, 1.5); break;
        case 'magnet': grow(b, v('pos') as Vec3, 1); break;
        case 'boost_pad': grow(b, v('pos') as Vec3, 3); break;
        default: if (v('pos')) grow(b, v('pos') as Vec3, half || 1);
    }
}

function shiftY(z: GenZone, dy: number): void {
    const bump = (p: unknown): unknown => (Array.isArray(p) && p.length === 3 ? [p[0], r2((p[1] as number) + dy), p[2]] : p);
    for (const key of ['pos', 'from', 'to']) if (z[key]) z[key] = bump(z[key]);
    if (Array.isArray(z.path)) z.path = z.path.map(bump);
}

export function courseId(course: Pick<Course, 'seed' | 'difficulty'>): string {
    return `gen_d${course.difficulty}_s${course.seed}`;
}

export function layoutCourse(course: Course): LaidOutCourse {
    const { segments, start, finish } = layoutSegments(course);
    const zones: GenZone[] = [...start.zones];
    for (const s of segments) zones.push(...s.zones);
    zones.push(...finish.zones);

    // Raise the course so no track sits near the kill plane.
    let minY = 0;
    for (const f of [...start.footprints, ...segments.flatMap((s) => s.footprints), ...finish.footprints]) minY = Math.min(minY, f.y0);
    const lift = minY < FLOOR_Y ? Math.ceil(FLOOR_Y - minY) : 0;
    if (lift) for (const z of zones) shiftY(z, lift);

    const bounds: Box = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
    for (const z of zones) extend(bounds, z);
    const pad = 8;

    const pal = palette(course);
    const finishEnd = finish.exit;
    const goalC: Vec3 = alongFlat({ ...finishEnd, yaw: finishEnd.yaw }, -FINISH_LEN / 2 + 1);
    const goalSize = r2(Math.min(5, course.width - 1));
    const map: MapDefinition = {
        id: courseId(course),
        schemaVersion: 2,
        name: `Procgen D${course.difficulty} · ${course.seed}`,
        description: `Generated course (${PALETTES[course.palette % PALETTES.length]?.name ?? 'procgen'}, difficulty ${course.difficulty}, seed ${course.seed}).`,
        version: '1.0.0',
        author: 'Procgen',
        difficulty: DIFFICULTY_NAME[course.difficulty - 1] as NonNullable<MapDefinition['difficulty']>,
        environment: pal.environment,
        nightMode: pal.night,
        backgroundColor: pal.background,
        zones: zones as unknown as MapDefinition['zones'],
        spawn: [0, r2(0.8 + lift), r2(-START_LEN / 2)],
        goal: { pos: [goalC[0], r2(goalC[1] + 1.5 + lift), goalC[2]], size: [goalSize, 4, goalSize] },
        bounds: {
            min: [r2(bounds.min[0] - pad), r2(bounds.min[1] - pad), r2(bounds.min[2] - pad)],
            max: [r2(bounds.max[0] + pad), r2(bounds.max[1] + pad + 12), r2(bounds.max[2] + pad)],
        },
        camera: { mode: 'follow', height: 12, offset: -20 },
    };

    // Routes: the primary lane first, then each branch's alternative lane.
    const build = (altAt: number): RouteVariant => {
        const legs: RouteLeg[] = [];
        const legSegment: number[] = [];
        segments.forEach((s, i) => {
            for (const l of i === altAt && s.alt ? s.alt : s.route) {
                legs.push(l);
                legSegment.push(i);
            }
        });
        return { name: altAt < 0 ? 'primary' : `branch-${altAt}`, legs, legSegment };
    };
    const routes = [build(-1)];
    segments.forEach((s, i) => { if (s.alt) routes.push(build(i)); });
    return { course, map, segments, routes, lift };
}

/** Static grammar problems over a laid-out course (slope, gap envelope, landings, corridors). */
export function courseConstraintProblems(laid: LaidOutCourse): string[] {
    return laid.segments.flatMap((s) => constraintProblems(s.facts, `segment ${s.index} (${s.spec.kind}/${s.spec.tier})`));
}
