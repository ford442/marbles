/**
 * The validation loop (Node / worker / server only: it runs the headless
 * Rapier harness). `generateCourse` plans a course, then repeatedly
 *
 *   1. checks the grammar constraints and the level-lab static + smoke checks,
 *   2. drives every route variant with the autopilot, collecting each segment
 *      that fails (after a failure the next segment is tried from its own
 *      entry, so one pass finds every bad segment),
 *   3. repairs only those segments (re-seed → easier tier → plain straight)
 *      and lays the course out again,
 *
 * for at most `maxRepairs` repair passes. A course that still fails, or whose
 * autopilot times vary too much between driving styles (par variance), is
 * rejected; callers move on to the next seed.
 */
import { mapToRuntimeLevel } from '../map-normalize.js';
import { buildHeadlessLevel } from '../../game/headless/headless-level.js';
import { autopilotSolve, reachabilitySmoke, replaySolution, solutionProblems, staticChecks } from '../../game/headless/level-checks.js';
import type { MapDefinition, RuntimeLevel } from '../../types/map.ts';
import { deriveSeed } from './rng.ts';
import { courseConstraintProblems, layoutCourse } from './layout.ts';
import { planCourse } from './plan.ts';
import type { Course, LaidOutCourse, RouteLeg, RouteVariant, SegmentSpec } from './types.ts';

/** Repair passes a seed gets before it is rejected. */
export const MAX_REPAIRS = 3;
/** Largest allowed relative spread of autopilot times across driving styles. */
export const MAX_PAR_SPREAD = 0.15;

/** One way of driving the course; the first style produces the recorded solution. */
interface DriveStyle {
    name: string;
    speedScale: number;
    yawStepDeg: number;
    hysteresis: number;
}

const STYLES: readonly DriveStyle[] = [
    { name: 'record', speedScale: 1, yawStepDeg: 5, hysteresis: 0 },
    { name: 'careful', speedScale: 0.8, yawStepDeg: 10, hysteresis: 0.2 },
    { name: 'bold', speedScale: 1.12, yawStepDeg: 5, hysteresis: 0 },
];

export interface Failure {
    variant: string;
    segment: number;
    style: string;
    kind: string;
    at: [number, number, number];
}

export interface PassReport {
    pass: number;
    failures: Failure[];
    problems: string[];
}

export interface GenerateOptions {
    maxRepairs?: number;
    /** Also drive the careful/bold styles (par variance + robustness). Default true. */
    probes?: boolean;
    maxParSpread?: number;
}

export interface GenerateResult {
    ok: boolean;
    seed: number;
    difficulty: number;
    /** Why the seed was rejected (empty when ok). */
    reasons: string[];
    /** The map, with `solution` and `medals` when ok. */
    map: MapDefinition;
    course: Course;
    passes: PassReport[];
    repairs: number;
    timeSec: number;
    /** Relative spread of the autopilot times across driving styles. */
    parSpread: number;
}

function toLevel(map: MapDefinition): RuntimeLevel {
    return mapToRuntimeLevel(map, 'json');
}

function pathLength(legs: RouteLeg[]): number {
    let len = 0;
    for (let i = 1; i < legs.length; i++) {
        const dx = legs[i]!.at[0] - legs[i - 1]!.at[0];
        const dz = legs[i]!.at[1] - legs[i - 1]!.at[1];
        len += Math.sqrt(dx * dx + dz * dz);
    }
    return len;
}

interface Drive {
    reached: boolean;
    timeSec: number;
    inputs: Array<{ frames: number; keys: string[]; yawDeg: number; jumpCharge?: number }>;
    failSegment: number;
    final: { x: number; y: number; z: number };
}

/** Drive a route (or the tail of one, from a segment's entry) with the autopilot. */
async function drive(laid: LaidOutCourse, level: RuntimeLevel, route: RouteVariant, style: DriveStyle, fromSegment: number): Promise<Drive> {
    const first = route.legSegment.findIndex((s) => s >= fromSegment);
    const legs = route.legs.slice(first < 0 ? route.legs.length : first);
    const legSegment = route.legSegment.slice(first < 0 ? route.legs.length : first);
    const cruise = laid.course.cruise * style.speedScale;
    const from = fromSegment < 0 ? null : laid.segments[fromSegment]?.entry;
    const start = from ? { x: from.x, y: from.y + laid.lift + 0.8, z: from.z } : level.spawn;
    const run: RuntimeLevel = from ? { ...level, spawn: start } : level;
    const maxSteps = Math.min(9000, Math.ceil((pathLength(legs) / 3.5) * 60) + 900);
    const res = autopilotSolve(await buildHeadlessLevel(run), run, {
        waypoints: legs.map((l) => ({
            at: l.at,
            speed: Math.min((l.speed ?? cruise) * style.speedScale, 12),
            ...(l.jump !== undefined ? { jump: l.jump } : {}),
            ...(l.radius !== undefined ? { radius: l.radius } : {}),
        })),
        maxSpeed: cruise,
        maxSteps,
        yawStepDeg: style.yawStepDeg,
        hysteresis: style.hysteresis,
    });
    // Blame the segment the marble was last on the ground for (a fall can run past later waypoints).
    const leg = Math.min(res.lastGroundedLeg ?? res.leg ?? 0, Math.max(legSegment.length - 1, 0));
    const failSegment = res.reached ? -1 : (legSegment[leg] ?? laid.segments.length - 1);
    return { reached: res.reached, timeSec: res.timeSec, inputs: res.inputs, failSegment, final: res.final };
}

/** The next spec for a segment that failed: re-seed, then ease, then a plain straight. */
export function repairSpec(spec: SegmentSpec, attempt: number): SegmentSpec {
    if (attempt <= 1) return { ...spec, seed: deriveSeed(spec.seed, `fix${attempt}`) };
    if (attempt === 2) return { ...spec, seed: deriveSeed(spec.seed, `fix${attempt}`), tier: Math.max(1, spec.tier - 1) };
    return { kind: 'straight', seed: deriveSeed(spec.seed, `fix${attempt}`), tier: 1 };
}

/** One evaluation of a laid-out course: static + smoke + every variant × style. */
async function evaluate(laid: LaidOutCourse, probes: boolean): Promise<{
    problems: string[];
    failures: Failure[];
    record: Drive | null;
    times: number[];
    recordVariant: string;
}> {
    const level = toLevel(laid.map);
    const problems = [
        ...courseConstraintProblems(laid),
        ...staticChecks(await buildHeadlessLevel(level), level),
        ...reachabilitySmoke(await buildHeadlessLevel(level), level).problems,
    ];
    const failures: Failure[] = [];
    const seen = new Set<number>();
    const times: number[] = [];
    let record: Drive | null = null;
    let recordVariant = '';
    const styles = probes ? STYLES : STYLES.slice(0, 1);

    for (const route of laid.routes) {
        const primary = route === laid.routes[0];
        for (const style of styles) {
            // Alternative lanes are only driven in the recording style; the other styles probe the primary route.
            if (!primary && style !== STYLES[0]) continue;
            let from = -1;
            for (let guard = 0; guard <= laid.segments.length; guard++) {
                const d = await drive(laid, level, route, style, from);
                if (d.reached) {
                    if (from < 0 && primary) {
                        // Normalise by the style's speed so only course-induced variance remains.
                        times.push(d.timeSec * style.speedScale);
                        if (style === STYLES[0]) { record = d; recordVariant = route.name; }
                    }
                    break;
                }
                const seg = d.failSegment;
                if (!seen.has(seg)) {
                    seen.add(seg);
                    failures.push({ variant: route.name, segment: seg, style: style.name, kind: laid.segments[seg]?.spec.kind ?? 'finish', at: [d.final.x, d.final.y, d.final.z] });
                }
                // Carry on from the next segment so one pass reports every bad segment.
                from = seg + 1;
                if (from >= laid.segments.length) break;
            }
        }
    }
    return { problems, failures, record, times, recordVariant };
}

/**
 * Plan, validate and repair one course. Never throws on a bad seed: the
 * result's `ok` says whether it is a playable, solved map.
 */
export async function generateCourse(seed: number, difficulty: number, options: GenerateOptions = {}): Promise<GenerateResult> {
    return validateCourse(planCourse(seed, difficulty), options);
}

/** Validate and repair an already planned course (also how tests and tools feed a hand-built segment list). */
export async function validateCourse(planned: Course, options: GenerateOptions = {}): Promise<GenerateResult> {
    const maxRepairs = options.maxRepairs ?? MAX_REPAIRS;
    const probes = options.probes ?? true;
    const maxSpread = options.maxParSpread ?? MAX_PAR_SPREAD;
    const { seed } = planned;
    let course = planned;
    const passes: PassReport[] = [];
    const tries: number[] = course.segments.map(() => 0);
    let laid = layoutCourse(course);
    const reasons: string[] = [];

    for (let pass = 0; ; pass++) {
        const ev = await evaluate(laid, probes);
        passes.push({ pass, failures: ev.failures, problems: ev.problems });
        const clean = ev.problems.length === 0 && ev.failures.length === 0 && ev.record;
        if (clean && ev.record) {
            const spread = ev.times.length > 1 ? (Math.max(...ev.times) - Math.min(...ev.times)) / Math.max(...ev.times) : 0;
            if (spread > maxSpread) {
                reasons.push(`par variance ${(spread * 100).toFixed(0)}% across driving styles exceeds ${(maxSpread * 100).toFixed(0)}%`);
                return { ok: false, seed, difficulty: course.difficulty, reasons, map: laid.map, course, passes, repairs: pass, timeSec: ev.record.timeSec, parSpread: spread };
            }
            const map = await finalizeMap(laid, ev.record);
            // Belt and braces: the recorded solution must replay to the goal on a fresh world.
            const level = toLevel(map);
            const replay = replaySolution(await buildHeadlessLevel(level), level);
            const bad = solutionProblems(replay, level);
            if (bad.length) {
                reasons.push(`recorded solution does not replay: ${bad.join('; ')}`);
                return { ok: false, seed, difficulty: course.difficulty, reasons, map, course, passes, repairs: pass, timeSec: ev.record.timeSec, parSpread: spread };
            }
            return { ok: true, seed, difficulty: course.difficulty, reasons: [], map, course, passes, repairs: pass, timeSec: ev.record.timeSec, parSpread: spread };
        }
        if (pass >= maxRepairs) {
            reasons.push(...ev.problems, ...ev.failures.map((f) => `segment ${f.segment} (${f.kind}) failed on ${f.variant}/${f.style} near (${f.at.map((v) => v.toFixed(1)).join(', ')})`));
            if (!ev.record && ev.failures.length === 0 && ev.problems.length === 0) reasons.push('no recorded solution');
            return { ok: false, seed, difficulty: course.difficulty, reasons, map: laid.map, course, passes, repairs: pass, timeSec: 0, parSpread: 0 };
        }
        // Repair only the segments that failed; everything after them just shifts.
        const bad = new Set(ev.failures.map((f) => f.segment).filter((s) => s >= 0 && s < course.segments.length));
        if (bad.size === 0 && ev.problems.length > 0) {
            // A static problem we cannot pin on one segment: re-seed the whole segment list tail-first.
            course.segments.forEach((_s, i) => bad.add(i));
        }
        const next = course.segments.map((spec, i) => {
            if (!bad.has(i)) return spec;
            tries[i] = (tries[i] ?? 0) + 1;
            return repairSpec(spec, tries[i] as number);
        });
        course = { ...course, segments: next };
        laid = layoutCourse(course);
    }
}

/** Add the recorded solution and medal thresholds to a validated map. */
export async function finalizeMap(laid: LaidOutCourse, record: Drive): Promise<MapDefinition> {
    const t = record.timeSec;
    const map = { ...laid.map };
    map.medals = {
        goldTime: Math.ceil(t * 0.95),
        silverTime: Math.ceil(t * 1.35),
        bronzeTime: Math.ceil(t * 2),
        parTime: Math.round(t * 1.1 * 10) / 10,
    };
    map.solution = {
        inputs: record.inputs.map((seg) => ({
            frames: seg.frames,
            keys: seg.keys,
            yawDeg: seg.yawDeg,
            ...(seg.jumpCharge !== undefined ? { jumpCharge: seg.jumpCharge } : {}),
        })) as NonNullable<MapDefinition['solution']>['inputs'],
        par: Number(t.toFixed(2)),
    };
    return map;
}

export interface AcceptedResult extends GenerateResult {
    /** Seeds tried, in order; the last one is `seed` of the result when ok. */
    tried: number[];
}

/**
 * `generateCourse`, moving on to derived seeds while a seed is rejected
 * (unsolvable or too much par variance). The first seed is tried as given,
 * so a seed that already generates well is never changed.
 */
export async function generateAccepted(seed: number, difficulty: number, options: GenerateOptions & { attempts?: number } = {}): Promise<AcceptedResult> {
    const attempts = Math.max(1, options.attempts ?? 8);
    const tried: number[] = [];
    let last: GenerateResult | null = null;
    for (let k = 0; k < attempts; k++) {
        const s = k === 0 ? seed : deriveSeed(seed, `retry${k}`);
        tried.push(s);
        last = await generateCourse(s, difficulty, options);
        if (last.ok) break;
    }
    return { ...(last as GenerateResult), tried };
}
