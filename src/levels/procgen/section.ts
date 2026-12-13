/**
 * "Generate section": stamp a generated stretch of track between two anchors
 * (the editor's two selected zones). Pure and DOM-free like the rest of
 * procgen: the same request always returns the same zones.
 *
 * The section keeps one heading (the 15° multiple that points most nearly at
 * B) so every grammar piece except `turn` and `branch` fits, runs grammar
 * segments while at least `CLOSE_MIN` metres remain, then closes with one
 * ramp that lands exactly on B. Slopes, gaps and landings are held to the
 * same constraints as whole courses (`constraintProblems`).
 */
import { createRng, deriveSeed } from './rng.ts';
import { r2, sinCosDeg } from './trig.ts';
import { MAX_SLOPE, MIN_LANDING, TIER, constraintProblems, tierValue } from './constraints.ts';
import { PALETTES, emitSegment, palette } from './segments.ts';
import { clampDifficulty } from './plan.ts';
import type { Cursor, Footprint, GenZone, RouteLeg, SegmentKind, SegmentSpec, Vec3 } from './types.ts';

/** Kinds that keep the heading (so they stay on the line to B). */
const STRAIGHT_KINDS: readonly SegmentKind[] = ['straight', 'drop', 'halfpipe', 'gap', 'rail', 'magnet', 'gauntlet'];
const WEIGHTS: Record<string, readonly number[]> = {
    straight: [5, 4, 3, 2, 2],
    drop: [1, 2, 2, 2, 2],
    halfpipe: [1, 2, 2, 2, 2],
    gap: [0, 2, 3, 3, 3],
    rail: [0, 0, 1, 2, 2],
    magnet: [0, 0, 0, 1, 2],
    gauntlet: [0, 1, 2, 2, 3],
};
/** Shortest closing ramp (m): a landing the marble can settle on before B. */
const CLOSE_MIN = MIN_LANDING;
/** Closest anchors that still leave room for a closing ramp. */
export const MIN_SECTION_DISTANCE = 2 * CLOSE_MIN;
/** Uphill the closing ramp may climb (rise/run). */
const MAX_UPHILL = 0.1;
const RESEEDS = 4;
const MAX_SEGMENTS = 12;

export interface SectionRequest {
    /** Where the section starts: a point on the top surface of the track, e.g. the end of a ramp. */
    from: Vec3;
    /** Where it must land: a point on the top surface of the next piece. */
    to: Vec3;
    seed: number;
    /** 1–5. */
    difficulty: number;
    /** Track width; defaults to the difficulty's. */
    width?: number;
}

export interface SectionResult {
    ok: boolean;
    /** Why no section could be made (empty when ok). */
    problems: string[];
    /** Heading in degrees (multiple of 15). */
    yaw: number;
    zones: GenZone[];
    specs: SegmentSpec[];
    /** Autopilot waypoints from `from` to `to` (excluding `from`). */
    route: RouteLeg[];
}

function horizontal(a: Vec3, b: Vec3): number {
    const dx = b[0] - a[0];
    const dz = b[2] - a[2];
    return Math.sqrt(dx * dx + dz * dz);
}

/** The 15° multiple whose forward vector has the largest dot with (dx, dz); pure arithmetic. */
export function headingToward(dx: number, dz: number): number {
    let best = 0;
    let bestDot = -Infinity;
    for (let yaw = 0; yaw < 360; yaw += 15) {
        const { sin, cos } = sinCosDeg(yaw);
        const dot = sin * dx + cos * dz;
        if (dot > bestDot + 1e-9) {
            bestDot = dot;
            best = yaw;
        }
    }
    return best;
}

function closingSlope(from: Vec3, to: Vec3): number {
    const run = horizontal(from, to);
    return run > 0 ? (from[1] - to[1]) / run : 0;
}

/** Does the closing ramp from `p` to `b` stay within the downhill / uphill limits? */
function closable(p: Vec3, b: Vec3): boolean {
    if (horizontal(p, b) < CLOSE_MIN) return false;
    const s = closingSlope(p, b);
    return s <= MAX_SLOPE * 0.8 && s >= -MAX_UPHILL;
}

/** Does `a` overlap a footprint already placed (same height band)? Sections keep one heading, so only a quick AABB check is needed. */
function crowded(a: Footprint, placed: Footprint[]): boolean {
    for (const b of placed) {
        if (Math.max(a.y0 - b.y1, b.y0 - a.y1) >= 5.5) continue;
        const ox = Math.abs(a.cx - b.cx) - (a.hl + b.hl);
        if (ox < 0 && Math.abs(a.cz - b.cz) < a.hw + b.hw) return true;
    }
    return false;
}

export function generateSection(req: SectionRequest): SectionResult {
    const difficulty = clampDifficulty(req.difficulty);
    const fail = (problems: string[], yaw = 0): SectionResult => ({ ok: false, problems, yaw, zones: [], specs: [], route: [] });
    const a = req.from;
    const b = req.to;
    const run = horizontal(a, b);
    if (run < MIN_SECTION_DISTANCE) {
        return fail([`anchors are ${r2(run)} m apart: a section needs at least ${MIN_SECTION_DISTANCE} m`]);
    }
    const yaw = headingToward(b[0] - a[0], b[2] - a[2]);
    const rng = createRng(`section/${req.seed >>> 0}/${difficulty}`);
    const width = req.width ?? tierValue(TIER.width, difficulty);
    const course = { width, cruise: tierValue(TIER.cruise, difficulty), palette: rng.int(0, PALETTES.length - 1) };
    const weights = STRAIGHT_KINDS.map((k) => WEIGHTS[k]?.[difficulty - 1] ?? 0);
    const target = Math.max(1, Math.round(tierValue(TIER.segments, difficulty) / 2) + rng.int(-1, 1));

    let cursor: Cursor = { x: a[0], y: a[1], z: a[2], yaw };
    const zones: GenZone[] = [];
    const specs: SegmentSpec[] = [];
    const route: RouteLeg[] = [];
    const placed: Footprint[] = [];
    let prev: SegmentKind | null = null;

    for (let i = 0; i < MAX_SEGMENTS && specs.length < target; i++) {
        const room = horizontal([cursor.x, cursor.y, cursor.z], b);
        if (room < CLOSE_MIN + 14) break;
        const w = weights.map((v, j) => (STRAIGHT_KINDS[j] === prev ? 0 : v));
        const kind = STRAIGHT_KINDS[rng.weighted(w)] as SegmentKind;
        const tier = Math.max(1, difficulty - (rng.chance(0.35) ? 1 : 0));
        let accepted = false;
        for (let attempt = 0; attempt <= RESEEDS && !accepted; attempt++) {
            const spec: SegmentSpec = attempt < RESEEDS
                ? { kind, seed: deriveSeed(req.seed, `s${i}.${attempt}`), tier }
                : { kind: 'straight', seed: deriveSeed(req.seed, `s${i}.plain`), tier: 1 };
            const out = emitSegment(spec, cursor, course);
            const exit: Vec3 = [out.exit.x, out.exit.y, out.exit.z];
            // Heading stays fixed; the exit must still leave room (and a gentle slope) for the closing ramp.
            if (out.exit.yaw !== yaw || constraintProblems(out.facts).length > 0) continue;
            if (!closable(exit, b) || out.footprints.some((f) => crowded(f, placed))) continue;
            zones.push(...out.zones);
            placed.push(...out.footprints);
            specs.push(spec);
            route.push(...out.route);
            cursor = out.exit;
            prev = spec.kind;
            accepted = true;
        }
        if (!accepted) break;
    }

    const end: Vec3 = [cursor.x, cursor.y, cursor.z];
    const slope = closingSlope(end, b);
    if (horizontal(end, b) < CLOSE_MIN || slope > MAX_SLOPE || slope < -MAX_UPHILL) {
        return fail([
            slope < -MAX_UPHILL
                ? `B is ${r2(b[1] - a[1])} m above A: the closing ramp would climb ${r2(-slope)} (limit ${MAX_UPHILL})`
                : `B is ${r2(a[1] - b[1])} m below A over ${r2(run)} m: the closing ramp would drop ${r2(slope)} (limit ${MAX_SLOPE}); move the anchors further apart or closer in height`,
        ], yaw);
    }
    const pal = palette(course);
    zones.push({
        type: 'ramp', from: end, to: [r2(b[0]), r2(b[1]), r2(b[2])], width: r2(width), thickness: 1,
        material: 'concrete', color: pal.trackAlt.map((v) => r2(v)),
    });
    route.push({ at: [r2(b[0]), r2(b[2])] });
    return { ok: true, problems: [], yaw, zones, specs, route };
}

/** The minimal zone shape the anchor helpers read (editor zones carry more). */
export interface AnchorZone {
    type?: string;
    pos?: ArrayLike<number> | { x: number; y: number; z: number };
    from?: ArrayLike<number> | { x: number; y: number; z: number };
    to?: ArrayLike<number> | { x: number; y: number; z: number };
    size?: ArrayLike<number> | { x: number; y: number; z: number };
}

function vec(v: AnchorZone['pos']): Vec3 | null {
    if (!v) return null;
    if ('x' in v) return [v.x, v.y, v.z];
    return [v[0] as number, v[1] as number, v[2] as number];
}

/**
 * The point of a zone a section attaches to. `exit`: where the marble leaves
 * the zone (a ramp's `to`); `entry`: where it arrives (a ramp's `from`). A box
 * is attached at the middle of its top face. Returns null for zones that are
 * not track.
 */
export function sectionAnchor(zone: AnchorZone | null | undefined, role: 'exit' | 'entry'): Vec3 | null {
    if (!zone) return null;
    if (zone.type === 'ramp') return vec(role === 'exit' ? zone.to : zone.from);
    if (zone.type === 'box') {
        const pos = vec(zone.pos);
        const size = vec(zone.size);
        return pos ? [pos[0], pos[1] + (size ? size[1] / 2 : 0), pos[2]] : null;
    }
    return null;
}
