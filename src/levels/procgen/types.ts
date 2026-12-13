/** Shared types for the seeded course generator. */
import type { MapDefinition, MapSolution } from '../../types/map.ts';
import type { SegmentFacts } from './constraints.ts';

export type Vec3 = [number, number, number];

/** Course difficulty (1 easiest … 5 hardest). */
export type Difficulty = 1 | 2 | 3 | 4 | 5;

export const SEGMENT_KINDS = [
    'straight', 'turn', 'drop', 'halfpipe', 'gap', 'rail', 'magnet', 'gauntlet', 'branch',
] as const;
export type SegmentKind = (typeof SEGMENT_KINDS)[number];

/**
 * One grammar production. A segment's geometry is a pure function of
 * `(kind, seed, tier)` and the cursor it starts from, so repairing a segment
 * means swapping its spec and laying the course out again: every later
 * segment keeps its own spec and just shifts.
 */
export interface SegmentSpec {
    kind: SegmentKind;
    /** Sub-seed for this segment's own random choices. */
    seed: number;
    /** 1–5: how hard this segment is (a repair lowers it). */
    tier: number;
}

/** A planned course: global parameters plus the ordered segment specs. */
export interface Course {
    seed: number;
    difficulty: Difficulty;
    /** Track width (m). */
    width: number;
    /** Cruise speed the validating autopilot is asked to hold (m/s). */
    cruise: number;
    palette: number;
    segments: SegmentSpec[];
}

/** Where the next piece starts: the centre of the previous piece's top surface at its far end. */
export interface Cursor {
    x: number;
    y: number;
    z: number;
    /** Heading in degrees (multiple of 15): forward is (sin yaw, cos yaw), as the autopilot reads yaw. */
    yaw: number;
}

/** One autopilot waypoint (see `Waypoint` in level-checks.js). */
export interface RouteLeg {
    at: [number, number];
    speed?: number;
    /** Jump charge (0–1) fired on arrival. */
    jump?: number;
    radius?: number;
}

/** Oriented ground rectangle of a track piece (for self-intersection tests). */
export interface Footprint {
    cx: number;
    cz: number;
    /** Unit forward direction. */
    dx: number;
    dz: number;
    /** Half length along `d`, half width across. */
    hl: number;
    hw: number;
    /** Range of the top surface height. */
    y0: number;
    y1: number;
}

export type GenZone = Record<string, unknown> & { type: string };

/** What a segment emitter returns. */
export interface Emitted {
    exit: Cursor;
    /** What the emitter measured about itself, for the grammar constraints. */
    facts: SegmentFacts;
    zones: GenZone[];
    footprints: Footprint[];
    /** Waypoints of the primary route through this segment. */
    route: RouteLeg[];
    /** Waypoints of an alternative route (branch segments), validated too. */
    alt?: RouteLeg[];
}

export interface LaidOutSegment extends Emitted {
    index: number;
    spec: SegmentSpec;
    entry: Cursor;
}

export interface RouteVariant {
    name: string;
    legs: RouteLeg[];
    /** Segment index each leg belongs to (the last leg is the goal). */
    legSegment: number[];
}

export interface LaidOutCourse {
    course: Course;
    map: MapDefinition;
    segments: LaidOutSegment[];
    /** The primary route first, then one variant per alternative branch lane. */
    routes: RouteVariant[];
    /** How far the whole course was raised to keep clear of the kill plane (m). */
    lift: number;
}

export interface Solved {
    solution: MapSolution;
    timeSec: number;
}
