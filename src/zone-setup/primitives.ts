/**
 * Level Format v2 primitives: the single typed builder for the data-driven
 * `box | ramp | mover | spinner | trigger` zone types and the gameplay
 * primitives `boost_pad | teleporter | magnet | rail`. The last two drive the
 * MarblePhysics kernels (`computeForceField`, `closestPointOnSegment` +
 * `computeSpringForce`) every fixed step through a pinned `SimKernels` set,
 * so ranked runs replay them bit for bit on the server.
 *
 * The module is split in two layers:
 *   - `compilePrimitive()` is pure: zone JSON → body poses, half-extents,
 *     surface properties and motion/trigger specs. The headless level harness
 *     (tests/levels/) and the editor reuse it without Filament.
 *   - `buildPrimitive()` turns a compiled primitive into Rapier bodies and
 *     Filament entities, registering every resource with the level's
 *     `ZoneScope` so `clearLevel()` disposes them (no leaked material
 *     instances by construction).
 *
 * Rotation is always given as named axes (`yawDeg`, `pitchDeg`, `rollDeg`)
 * and converted with `quatFromYawPitchRoll` — never positional Euler args.
 */
import type {
    BoostPadZone, BoxZone, Color, MagnetZone, MoverZone, RailZone, RampZone, Rotation, SpinnerZone, TeleporterZone,
    TriggerZone,
} from '../types/generated/map-schema.ts';
import { quatFromYawPitchRoll, quatMultiply, quatRotateVec3, type Quat, type Vec3 } from '../math.ts';
import { applyVelocityChange, type ImpulseBody } from '../game/systems/body-impulse.ts';
import type { SimColliderSpec } from '../game/systems/physics-world.ts';
import { getSimKernels, type SimKernels } from '../wasm-bridge.js';

export type Vec3Input = readonly [number, number, number] | { x: number; y: number; z: number };

// Authored primitive shapes come from the map schema (one source of truth with
// ajv validation and the editor); see src/types/map.ts.
export type {
    BoxZone, RampZone, MoverZone, SpinnerZone, TriggerZone, BoostPadZone, TeleporterZone, MagnetZone, RailZone,
};
export type RGB = Color;
export type RotationSpec = Rotation;
export type MoverEase = NonNullable<MoverZone['ease']>;
export type TriggerAction = TriggerZone['do'];
/** Surface fields shared by the solid primitives (box, ramp, mover, spinner). */
type SurfaceFields = Pick<BoxZone, 'color' | 'material' | 'friction' | 'restitution'>;

export type PrimitiveZone =
    | BoxZone | RampZone | MoverZone | SpinnerZone | TriggerZone
    | BoostPadZone | TeleporterZone | MagnetZone | RailZone;

export const PRIMITIVE_TYPES = [
    'box', 'ramp', 'mover', 'spinner', 'trigger', 'boost_pad', 'teleporter', 'magnet', 'rail',
] as const;
export type PrimitiveType = (typeof PRIMITIVE_TYPES)[number];

export function isPrimitiveType(type: unknown): type is PrimitiveType {
    return typeof type === 'string' && (PRIMITIVE_TYPES as readonly string[]).includes(type);
}

/** Physical defaults per surface; render presets carry no friction. */
const SURFACE_PHYSICS: Readonly<Record<string, { friction?: number; restitution?: number }>> = {
    ice: { friction: 0.03 },
    neon_ice: { friction: 0.03 },
    crystal: { friction: 0.2 },
    glass: { friction: 0.2 },
    metal: { friction: 0.4 },
    rubber: { friction: 0.9, restitution: 0.75 },
    sand: { friction: 0.9 },
    concrete: { friction: 0.7 },
    wood: { friction: 0.6 },
    obsidian: { friction: 0.5 },
    volcanicRock: { friction: 0.6 },
};

const DEFAULT_COLOR: RGB = [0.45, 0.45, 0.5];
const DEFAULT_MOVER_COLOR: RGB = [0.9, 0.55, 0.15];
const DEFAULT_SPINNER_COLOR: RGB = [0.85, 0.2, 0.35];
const DEFAULT_RAMP_THICKNESS = 0.5;
const TRIGGER_PAD_HEIGHT = 0.05;
const DEG = Math.PI / 180;

// Gameplay primitive defaults (documented in assets/schemas/map-schema.json).
const BOOST_PAD_SIZE: Vec3 = { x: 3, y: 0.1, z: 3 };
/** A boost pad catches marbles whose centre is up to this high above it. */
const BOOST_PAD_REACH = 1.2;
const BOOST_STRENGTH = 10;
const BOOST_COOLDOWN = 0.5;
const BOOST_COLOR: RGB = [0.1, 0.95, 0.85];
const PORTAL_SIZE: Vec3 = { x: 2, y: 2, z: 2 };
const PORTAL_COLOR: RGB = [0.85, 0.2, 0.95];
const PORTAL_EXIT_COLOR: RGB = [0.2, 0.75, 1];
const MAGNET_RADIUS = 8;
const MAGNET_FALLOFF = 2;
const MAGNET_MIN_DIST = 0.75;
const MAGNET_SIZE: Vec3 = { x: 1, y: 1, z: 1 };
const MAGNET_ATTRACT_COLOR: RGB = [0.9, 0.2, 0.2];
const MAGNET_REPEL_COLOR: RGB = [0.2, 0.4, 0.95];
const RAIL_RADIUS = 1.2;
const RAIL_STIFFNESS = 80;
const RAIL_DAMPING = 8;
const RAIL_DRIVE = 20;
const RAIL_THICKNESS = 0.12;
const RAIL_COLOR: RGB = [0.78, 0.82, 0.88];

export function toVec3(v: Vec3Input | undefined, fallback: Vec3 = { x: 0, y: 0, z: 0 }): Vec3 {
    if (!v) return fallback;
    if (Array.isArray(v)) return { x: Number(v[0]), y: Number(v[1]), z: Number(v[2]) };
    const o = v as { x: number; y: number; z: number };
    return { x: Number(o.x), y: Number(o.y), z: Number(o.z) };
}

export function rotationFromSpec(rot: RotationSpec | undefined): Quat {
    return quatFromYawPitchRoll({
        yaw: (rot?.yawDeg ?? 0) * DEG,
        pitch: (rot?.pitchDeg ?? 0) * DEG,
        roll: (rot?.rollDeg ?? 0) * DEG,
    });
}

function halfOf(size: Vec3): Vec3 {
    return { x: size.x / 2, y: size.y / 2, z: size.z / 2 };
}

function add(a: Vec3, b: Vec3): Vec3 {
    return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

function sub(a: Vec3, b: Vec3): Vec3 {
    return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

function lerp(a: Vec3, b: Vec3, t: number): Vec3 {
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t };
}

function length(v: Vec3): number {
    return Math.hypot(v.x, v.y, v.z);
}

export interface Pose {
    pos: Vec3;
    rot: Quat;
}

export interface CompiledBody extends Pose {
    kind: 'fixed' | 'kinematic' | 'sensor';
    halfExtents: Vec3;
    friction: number | undefined;
    restitution: number | undefined;
    color: RGB;
    material: string | undefined;
}

/** An oriented box volume (trigger, pad, portal). */
export type Volume = Pose & { halfExtents: Vec3 };

/** A render-only piece of a primitive (pads, rail segments, a visual magnet core). */
export interface CompiledVisual {
    pose: Pose;
    halfExtents: Vec3;
    color: RGB;
    material?: string | undefined;
}

/** Per-step behaviour `ZoneScope.tick` runs for the gameplay primitives. */
export type EffectSpec =
    | { kind: 'boost'; volume: Volume; dv: Vec3; cooldown: number }
    | { kind: 'teleport'; a: Volume; b: Volume; twoWay: boolean; keepVelocity: boolean; exitVelocity: Vec3 }
    | { kind: 'magnet'; pos: Vec3; strength: number; radius: number; falloff: number; minDist: number }
    | {
        kind: 'rail'; points: Vec3[]; radius: number; stiffness: number; damping: number;
        speed: number; drive: number; reverse: boolean;
    };

export interface CompiledPrimitive {
    type: PrimitiveType;
    /** The solid / anchor body (gameplay primitives: the volume or core the editor picks). */
    body: CompiledBody;
    /** Kinematic pose at simulated time `t` seconds (movers and spinners). */
    poseAt?: (t: number) => Pose;
    trigger?: { on: 'enter' | 'stay'; action: TriggerAction; padColor: RGB | undefined };
    effect?: EffectSpec;
    visuals?: CompiledVisual[];
}

function surface(zone: SurfaceFields, fallbackColor: RGB) {
    const phys = zone.material ? SURFACE_PHYSICS[zone.material] : undefined;
    return {
        friction: zone.friction ?? phys?.friction,
        restitution: zone.restitution ?? phys?.restitution,
        color: zone.color ?? fallbackColor,
        material: zone.material,
    };
}

/** Box whose top-surface centre line runs from `from` to `to`. */
function compileRamp(zone: RampZone, offset: Vec3): CompiledBody {
    const from = add(toVec3(zone.from), offset);
    const to = add(toVec3(zone.to), offset);
    const d = sub(to, from);
    const horiz = Math.hypot(d.x, d.z);
    const len = length(d);
    const thickness = zone.thickness ?? DEFAULT_RAMP_THICKNESS;
    // Yaw points local +Z along the ramp; pitch about local X tilts it so the
    // far end rises for dy > 0 (right-hand rule: +pitch lowers +Z).
    const rot = quatFromYawPitchRoll({
        yaw: Math.atan2(d.x, d.z),
        pitch: -Math.atan2(d.y, horiz),
    });
    const down = quatRotateVec3(rot, { x: 0, y: -thickness / 2, z: 0 });
    return {
        kind: 'fixed',
        pos: add(lerp(from, to, 0.5), down),
        rot,
        halfExtents: { x: zone.width / 2, y: thickness / 2, z: len / 2 },
        ...surface(zone, DEFAULT_COLOR),
    };
}

function easeCycle(u: number, ease: MoverEase): number {
    return ease === 'sine' ? (1 - Math.cos(Math.PI * u)) / 2 : u;
}

/** Arc-length sampler over a polyline. */
function polylineSampler(points: Vec3[]): (s: number) => Vec3 {
    const segs: number[] = [];
    let total = 0;
    for (let i = 1; i < points.length; i++) {
        const l = length(sub(points[i]!, points[i - 1]!));
        segs.push(l);
        total += l;
    }
    return (s: number) => {
        if (!(total > 0)) return points[0]!;
        let dist = Math.min(Math.max(s, 0), 1) * total;
        for (let i = 0; i < segs.length; i++) {
            const l = segs[i]!;
            if (dist <= l || i === segs.length - 1) {
                return lerp(points[i]!, points[i + 1]!, l > 0 ? Math.min(dist / l, 1) : 0);
            }
            dist -= l;
        }
        return points[points.length - 1]!;
    };
}

export function moverPoseFn(zone: MoverZone, offset: Vec3, rot: Quat): (t: number) => Pose {
    const points = zone.path.map((p) => add(toVec3(p), offset));
    if (zone.loop) points.push(points[0]!);
    const sample = polylineSampler(points);
    const period = zone.period > 0 ? zone.period : 1;
    const ease = zone.ease ?? 'sine';
    const phase = zone.phase ?? 0;
    return (t: number) => {
        const cycle = (((t / period + phase) % 1) + 1) % 1;
        let s: number;
        if (zone.loop) {
            s = easeCycle(cycle, ease === 'sine' ? 'linear' : ease);
        } else {
            // Ping-pong: 0 → 1 over the first half, back over the second.
            const tri = cycle < 0.5 ? cycle * 2 : 2 - cycle * 2;
            s = easeCycle(tri, ease);
        }
        return { pos: sample(s), rot };
    };
}

const AXES: Record<'x' | 'y' | 'z', Vec3> = {
    x: { x: 1, y: 0, z: 0 },
    y: { x: 0, y: 1, z: 0 },
    z: { x: 0, y: 0, z: 1 },
};

export function spinnerPoseFn(zone: SpinnerZone, pos: Vec3, base: Quat): (t: number) => Pose {
    const axis = AXES[zone.axis] ?? AXES.y;
    const omega = (zone.rpm / 60) * 2 * Math.PI;
    const start = (zone.phaseDeg ?? 0) * DEG;
    return (t: number) => {
        const a = (start + omega * t) / 2;
        const spin: Quat = { x: axis.x * Math.sin(a), y: axis.y * Math.sin(a), z: axis.z * Math.sin(a), w: Math.cos(a) };
        // Spin about the zone's own (rotated) axis.
        return { pos, rot: quatMultiply(base, spin) };
    };
}

function normalize(v: Vec3, fallback: Vec3): Vec3 {
    const len = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
    return len > 1e-9 ? { x: v.x / len, y: v.y / len, z: v.z / len } : fallback;
}

/** Pose of a thin box along the segment a → b (render only). */
function segmentPose(a: Vec3, b: Vec3): Pose & { length: number } {
    const d = sub(b, a);
    return {
        pos: lerp(a, b, 0.5),
        rot: quatFromYawPitchRoll({ yaw: Math.atan2(d.x, d.z), pitch: -Math.atan2(d.y, Math.hypot(d.x, d.z)) }),
        length: length(d),
    };
}

function sensorBody(volume: Volume, color: RGB): CompiledBody {
    return { kind: 'sensor', ...volume, friction: undefined, restitution: undefined, color, material: undefined };
}

/** Thin pad at the bottom of a volume. */
function floorPad(volume: Volume, color: RGB, height = TRIGGER_PAD_HEIGHT): CompiledVisual {
    const half = { x: volume.halfExtents.x, y: height / 2, z: volume.halfExtents.z };
    return {
        pose: { pos: add(volume.pos, quatRotateVec3(volume.rot, { x: 0, y: -volume.halfExtents.y + half.y, z: 0 })), rot: volume.rot },
        halfExtents: half,
        color,
    };
}

function compileBoostPad(zone: BoostPadZone, offset: Vec3): CompiledPrimitive {
    const rot = rotationFromSpec(zone.rot);
    const top = add(toVec3(zone.pos), offset);
    const size = zone.size ? toVec3(zone.size) : BOOST_PAD_SIZE;
    const color = zone.color ?? BOOST_COLOR;
    const up = (y: number) => add(top, quatRotateVec3(rot, { x: 0, y, z: 0 }));
    // Volume from the pad's underside to BOOST_PAD_REACH above its top.
    const volume: Volume = {
        pos: up((BOOST_PAD_REACH - size.y) / 2),
        rot,
        halfExtents: { x: size.x / 2, y: (BOOST_PAD_REACH + size.y) / 2, z: size.z / 2 },
    };
    const dir = normalize(quatRotateVec3(rot, normalize(toVec3(zone.dir, { x: 0, y: 0, z: 1 }), { x: 0, y: 0, z: 1 })), { x: 0, y: 0, z: 1 });
    const strength = zone.strength ?? BOOST_STRENGTH;
    return {
        type: 'boost_pad',
        body: sensorBody(volume, color),
        effect: {
            kind: 'boost', volume, cooldown: zone.cooldown ?? BOOST_COOLDOWN,
            dv: { x: dir.x * strength, y: dir.y * strength, z: dir.z * strength },
        },
        visuals: [{ pose: { pos: up(-size.y / 2), rot }, halfExtents: halfOf(size), color }],
    };
}

function compileTeleporter(zone: TeleporterZone, offset: Vec3): CompiledPrimitive {
    const half = halfOf(zone.size ? toVec3(zone.size) : PORTAL_SIZE);
    const ident: Quat = { x: 0, y: 0, z: 0, w: 1 };
    const a: Volume = { pos: add(toVec3(zone.pos), offset), rot: ident, halfExtents: half };
    const b: Volume = { pos: add(toVec3(zone.exit), offset), rot: ident, halfExtents: half };
    const color = zone.color ?? PORTAL_COLOR;
    return {
        type: 'teleporter',
        body: sensorBody(a, color),
        effect: {
            kind: 'teleport', a, b,
            twoWay: zone.twoWay ?? false,
            keepVelocity: zone.keepVelocity ?? true,
            exitVelocity: toVec3(zone.exitVelocity),
        },
        visuals: [floorPad(a, color, 0.1), floorPad(b, zone.exitColor ?? PORTAL_EXIT_COLOR, 0.1)],
    };
}

function compileMagnet(zone: MagnetZone, offset: Vec3): CompiledPrimitive {
    const pos = add(toVec3(zone.pos), offset);
    const core: Volume = { pos, rot: { x: 0, y: 0, z: 0, w: 1 }, halfExtents: halfOf(zone.size ? toVec3(zone.size) : MAGNET_SIZE) };
    const color = zone.color ?? (zone.strength < 0 ? MAGNET_REPEL_COLOR : MAGNET_ATTRACT_COLOR);
    const solid = zone.solid ?? false;
    const body: CompiledBody = solid
        ? { kind: 'fixed', ...core, friction: undefined, restitution: undefined, color, material: 'metal' }
        : sensorBody(core, color);
    return {
        type: 'magnet',
        body,
        effect: {
            kind: 'magnet', pos, strength: zone.strength,
            radius: zone.radius ?? MAGNET_RADIUS,
            falloff: zone.falloff ?? MAGNET_FALLOFF,
            minDist: zone.minDist ?? MAGNET_MIN_DIST,
        },
        ...(solid ? {} : { visuals: [{ pose: core, halfExtents: core.halfExtents, color, material: 'metal' }] }),
    };
}

function compileRail(zone: RailZone, offset: Vec3): CompiledPrimitive {
    const points = zone.path.map((p) => add(toVec3(p), offset));
    const color = zone.color ?? RAIL_COLOR;
    const visuals: CompiledVisual[] = [];
    for (let i = 1; i < points.length; i++) {
        const seg = segmentPose(points[i - 1]!, points[i]!);
        if (!(seg.length > 0)) continue;
        visuals.push({
            pose: seg,
            halfExtents: { x: RAIL_THICKNESS / 2, y: RAIL_THICKNESS / 2, z: seg.length / 2 },
            color,
            material: 'metal',
        });
    }
    const first = visuals[0];
    const anchor: Volume = first
        ? { ...first.pose, halfExtents: first.halfExtents }
        : { pos: points[0]!, rot: { x: 0, y: 0, z: 0, w: 1 }, halfExtents: { x: 0.1, y: 0.1, z: 0.1 } };
    return {
        type: 'rail',
        body: sensorBody(anchor, color),
        effect: {
            kind: 'rail', points,
            radius: zone.radius ?? RAIL_RADIUS,
            stiffness: zone.stiffness ?? RAIL_STIFFNESS,
            damping: zone.damping ?? RAIL_DAMPING,
            speed: zone.speed ?? 0,
            drive: zone.drive ?? RAIL_DRIVE,
            reverse: zone.reverse ?? false,
        },
        visuals,
    };
}

/**
 * Pure compile step. `offset` is added to every position (zone stamps placed
 * inside composite zones); top-level primitives use the origin.
 */
export function compilePrimitive(zone: PrimitiveZone, offset: Vec3 = { x: 0, y: 0, z: 0 }): CompiledPrimitive {
    switch (zone.type) {
        case 'box': {
            const rot = rotationFromSpec(zone.rot);
            return {
                type: 'box',
                body: {
                    kind: 'fixed',
                    pos: add(toVec3(zone.pos), offset),
                    rot,
                    halfExtents: halfOf(toVec3(zone.size)),
                    ...surface(zone, DEFAULT_COLOR),
                },
            };
        }
        case 'ramp':
            return { type: 'ramp', body: compileRamp(zone, offset) };
        case 'mover': {
            const rot = rotationFromSpec(zone.rot);
            const poseAt = moverPoseFn(zone, offset, rot);
            const start = poseAt(0);
            return {
                type: 'mover',
                body: {
                    kind: 'kinematic',
                    pos: start.pos,
                    rot,
                    halfExtents: halfOf(toVec3(zone.size)),
                    ...surface(zone, DEFAULT_MOVER_COLOR),
                },
                poseAt,
            };
        }
        case 'spinner': {
            const base = rotationFromSpec(zone.rot);
            const pos = add(toVec3(zone.pos), offset);
            const poseAt = spinnerPoseFn(zone, pos, base);
            return {
                type: 'spinner',
                body: {
                    kind: 'kinematic',
                    pos,
                    rot: poseAt(0).rot,
                    halfExtents: halfOf(toVec3(zone.size)),
                    ...surface(zone, DEFAULT_SPINNER_COLOR),
                },
                poseAt,
            };
        }
        case 'trigger':
            return {
                type: 'trigger',
                body: {
                    kind: 'sensor',
                    pos: add(toVec3(zone.pos), offset),
                    rot: rotationFromSpec(zone.rot),
                    halfExtents: halfOf(toVec3(zone.size)),
                    friction: undefined,
                    restitution: undefined,
                    color: zone.color ?? DEFAULT_COLOR,
                    material: undefined,
                },
                trigger: { on: zone.on ?? 'enter', action: zone.do ?? {}, padColor: zone.color },
            };
        case 'boost_pad':
            return compileBoostPad(zone, offset);
        case 'teleporter':
            return compileTeleporter(zone, offset);
        case 'magnet':
            return compileMagnet(zone, offset);
        case 'rail':
            return compileRail(zone, offset);
        default: {
            const unknown: never = zone;
            throw new Error(`[primitives] unknown primitive type ${(unknown as { type?: string }).type}`);
        }
    }
}

/** True when the point lies inside the oriented box. */
export function pointInBody(body: Pose & { halfExtents: Vec3 }, p: Vec3, margin = 0): boolean {
    const inv: Quat = { x: -body.rot.x, y: -body.rot.y, z: -body.rot.z, w: body.rot.w };
    const local = quatRotateVec3(inv, sub(p, body.pos));
    const h = body.halfExtents;
    return Math.abs(local.x) <= h.x + margin
        && Math.abs(local.y) <= h.y + margin
        && Math.abs(local.z) <= h.z + margin;
}

// ── Runtime (bodies, entities, per-level scope) ─────────────────────────────

/** Minimal Rapier/worker body surface the scope drives. */
export interface ScopeBody extends ImpulseBody {
    translation(): Vec3;
    linvel(): Vec3;
    setLinvel(v: Vec3, wake: boolean): void;
    setAngvel?(v: Vec3, wake: boolean): void;
    setTranslation?(t: Vec3, wake: boolean): void;
    setNextKinematicTranslation(t: Vec3): void;
    setNextKinematicRotation(r: Quat): void;
}

interface AnimatedEntry {
    body: ScopeBody;
    entity: unknown;
    halfExtents: Vec3;
    poseAt: (t: number) => Pose;
}

interface TriggerEntry {
    volume: Pose & { halfExtents: Vec3 };
    on: 'enter' | 'stay';
    action: TriggerAction;
    inside: WeakSet<object>;
}

/** A gameplay primitive's per-step behaviour plus its per-marble state. */
interface EffectEntry {
    spec: EffectSpec;
    /** boost: sim time of the marble's last boost; teleport: which ends it is inside. */
    state: WeakMap<object, number | { inA: boolean; inB: boolean }>;
}

export interface ScopeMarble {
    rigidBody: ScopeBody;
    respawnPos?: Vec3;
    initialPos?: Vec3;
}

/** Host fields `ZoneScope` reads; satisfied by MarblesGame and the headless host. */
export interface ZoneScopeHost {
    world?: { removeRigidBody(body: unknown): void } | null | undefined;
    physicsBackend?: { isWorkerMode?(): boolean } | null | undefined;
    scene?: { remove(entity: unknown): void; addEntity?(entity: unknown): void } | null | undefined;
    engine?: {
        destroyEntity(entity: unknown): void;
        destroyMaterialInstance(mi: unknown): void;
        getTransformManager?(): {
            getInstance(entity: unknown): unknown;
            setTransform(inst: unknown, mat: ArrayLike<number>): void;
        };
    } | null | undefined;
    marbles?: ScopeMarble[] | undefined;
    /**
     * Kernels for magnet / rail forces. A ranked run pins them (run-world.ts);
     * otherwise the active MarblePhysics backend (`getSimKernels()`).
     */
    simKernels?: SimKernels | null | undefined;
}

/**
 * Owns everything the v2 builder creates for one level. `clearLevel()` calls
 * `dispose()`; nothing created through `buildPrimitive` outlives the level.
 */
export class ZoneScope {
    bodies: unknown[] = [];
    entities: unknown[] = [];
    materialInstances: unknown[] = [];
    animated: AnimatedEntry[] = [];
    triggers: TriggerEntry[] = [];
    effects: EffectEntry[] = [];

    addBody<T>(body: T): T {
        this.bodies.push(body);
        return body;
    }

    addEntity<T>(entity: T): T {
        this.entities.push(entity);
        return entity;
    }

    addMaterialInstance<T>(mi: T): T {
        this.materialInstances.push(mi);
        return mi;
    }

    addAnimated(entry: AnimatedEntry): void {
        this.animated.push(entry);
    }

    addTrigger(volume: Pose & { halfExtents: Vec3 }, on: 'enter' | 'stay', action: TriggerAction): void {
        this.triggers.push({ volume, on, action, inside: new WeakSet() });
    }

    addEffect(spec: EffectSpec): void {
        this.effects.push({ spec, state: new WeakMap() });
    }

    get size(): number {
        return this.bodies.length + this.entities.length + this.materialInstances.length;
    }

    /** Simulated seconds since the level was built (drives movers/spinners). */
    time = 0;

    /**
     * Advance kinematic primitives by `dt` simulated seconds (frozen while
     * `paused`, e.g. time-stop) and run trigger volumes against the host's
     * marbles. `setTransform` (optional) pushes each new pose to its entity.
     */
    tick(
        host: ZoneScopeHost,
        dt: number,
        setTransform?: (entry: AnimatedEntry, pose: Pose) => void,
        paused = false,
    ): void {
        if (!paused && dt > 0) this.time += dt;
        for (const entry of this.animated) {
            const pose = entry.poseAt(this.time);
            entry.body.setNextKinematicTranslation(pose.pos);
            entry.body.setNextKinematicRotation(pose.rot);
            setTransform?.(entry, pose);
        }
        if (!host.marbles) return;
        if (this.triggers.length > 0) {
            for (const marble of host.marbles) {
                const rb = marble.rigidBody;
                if (!rb) continue;
                const p = rb.translation();
                for (const trig of this.triggers) {
                    const inside = pointInBody(trig.volume, p);
                    const wasInside = trig.inside.has(marble);
                    if (inside && !wasInside) trig.inside.add(marble);
                    else if (!inside && wasInside) trig.inside.delete(marble);
                    if (inside && (trig.on === 'stay' || !wasInside)) {
                        runTriggerAction(marble, trig.action);
                    }
                }
            }
        }
        if (this.effects.length > 0) {
            const kernels = host.simKernels ?? getSimKernels();
            for (const fx of this.effects) {
                for (const marble of host.marbles) {
                    if (marble.rigidBody) runEffect(fx, marble, kernels, dt, this.time);
                }
            }
        }
    }

    /**
     * Push the current kinematic poses to their entities without touching
     * bodies or triggers: a ranked run advances the scope itself, once per
     * fixed step, and the frame loop only redraws.
     */
    syncVisuals(setTransform: (entry: AnimatedEntry, pose: Pose) => void): void {
        for (const entry of this.animated) setTransform(entry, entry.poseAt(this.time));
    }

    dispose(host: ZoneScopeHost): void {
        const workerActive = Boolean(host.physicsBackend?.isWorkerMode?.());
        if (!workerActive && host.world) {
            for (const body of this.bodies) host.world.removeRigidBody(body);
        }
        for (const entity of this.entities) {
            host.scene?.remove(entity);
            host.engine?.destroyEntity(entity);
        }
        for (const mi of this.materialInstances) host.engine?.destroyMaterialInstance(mi);
        this.bodies = [];
        this.entities = [];
        this.materialInstances = [];
        this.animated = [];
        this.triggers = [];
        this.effects = [];
        this.time = 0;
    }
}

/** Closer than 1 mm (f32 kernels return clamped endpoints to ~1e-6). */
function nearPoint(a: Vec3, b: Vec3): boolean {
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    const dz = a.z - b.z;
    return dx * dx + dy * dy + dz * dz < 1e-6;
}

function teleport(rb: ScopeBody, dest: Vec3, keepVelocity: boolean, exitVelocity: Vec3): void {
    rb.setTranslation?.(dest, true);
    if (!keepVelocity) {
        rb.setLinvel(exitVelocity, true);
        rb.setAngvel?.({ x: 0, y: 0, z: 0 }, true);
    }
}

/**
 * One fixed step of a gameplay primitive on one marble. Only `+ − × ÷ sqrt`
 * and the pinned kernels touch the marble, so the result is bit-identical
 * wherever the same kernel backend runs (see SimKernels in wasm-bridge.js).
 */
function runEffect(fx: EffectEntry, marble: ScopeMarble, kernels: SimKernels, dt: number, time: number): void {
    const rb = marble.rigidBody;
    const spec = fx.spec;
    const p = rb.translation();
    switch (spec.kind) {
        case 'boost': {
            if (!pointInBody(spec.volume, p)) return;
            const last = fx.state.get(marble);
            if (typeof last === 'number' && time - last < spec.cooldown) return;
            fx.state.set(marble, time);
            applyVelocityChange(rb, spec.dv);
            return;
        }
        case 'teleport': {
            const prev = fx.state.get(marble);
            const st = typeof prev === 'object' ? prev : { inA: false, inB: false };
            const inA = pointInBody(spec.a, p);
            const inB = pointInBody(spec.b, p);
            if (inA && !st.inA) {
                teleport(rb, spec.b.pos, spec.keepVelocity, spec.exitVelocity);
                // Arriving inside the exit must not count as entering it.
                st.inA = false;
                st.inB = true;
            } else if (spec.twoWay && inB && !st.inB) {
                teleport(rb, spec.a.pos, spec.keepVelocity, spec.exitVelocity);
                st.inA = true;
                st.inB = false;
            } else {
                st.inA = inA;
                st.inB = inB;
            }
            fx.state.set(marble, st);
            return;
        }
        case 'magnet': {
            const f = kernels.computeForceField(
                spec.pos.x, spec.pos.y, spec.pos.z, p.x, p.y, p.z,
                spec.strength, spec.falloff, spec.minDist, spec.radius, 0,
            );
            if (f.x !== 0 || f.y !== 0 || f.z !== 0) {
                applyVelocityChange(rb, { x: f.x * dt, y: f.y * dt, z: f.z * dt });
            }
            return;
        }
        case 'rail': {
            const pts = spec.points;
            let best: Vec3 | null = null;
            let bestD2 = Infinity;
            let seg = 0;
            for (let i = 1; i < pts.length; i++) {
                const a = pts[i - 1]!;
                const b = pts[i]!;
                const c = kernels.closestPointOnSegment(a.x, a.y, a.z, b.x, b.y, b.z, p.x, p.y, p.z);
                const dx = c.x - p.x;
                const dy = c.y - p.y;
                const dz = c.z - p.z;
                const d2 = dx * dx + dy * dy + dz * dz;
                if (d2 < bestD2) {
                    bestD2 = d2;
                    best = c;
                    seg = i - 1;
                }
            }
            if (!best || bestD2 > spec.radius * spec.radius) return;
            // Free at either end of the rail, so a marble rides off it.
            if (nearPoint(best, pts[0]!) || nearPoint(best, pts[pts.length - 1]!)) return;
            const v = rb.linvel();
            const f = kernels.computeSpringForce(
                p.x, p.y, p.z, best.x, best.y, best.z, 0, spec.stiffness, spec.damping, v.x, v.y, v.z,
            );
            let dvx = f.x * dt;
            let dvy = f.y * dt;
            let dvz = f.z * dt;
            if (spec.speed > 0) {
                const a = pts[seg]!;
                const b = pts[seg + 1]!;
                const sign = spec.reverse ? -1 : 1;
                const t = normalize({ x: (b.x - a.x) * sign, y: (b.y - a.y) * sign, z: (b.z - a.z) * sign }, { x: 0, y: 0, z: 0 });
                const along = v.x * t.x + v.y * t.y + v.z * t.z;
                if (along < spec.speed) {
                    const push = Math.min(spec.drive * dt, spec.speed - along);
                    dvx += t.x * push;
                    dvy += t.y * push;
                    dvz += t.z * push;
                }
            }
            applyVelocityChange(rb, { x: dvx, y: dvy, z: dvz });
            return;
        }
        default: {
            const unknown: never = spec;
            throw new Error(`[primitives] unknown effect ${(unknown as { kind?: string }).kind}`);
        }
    }
}

export function runTriggerAction(marble: ScopeMarble, action: TriggerAction): void {
    const rb = marble.rigidBody;
    if (action.respawn) {
        const target = marble.respawnPos ?? marble.initialPos;
        if (target && rb.setTranslation) {
            rb.setTranslation(target, true);
            rb.setLinvel({ x: 0, y: 0, z: 0 }, true);
            rb.setAngvel?.({ x: 0, y: 0, z: 0 }, true);
        }
        return;
    }
    if (action.setVelocity) rb.setLinvel(toVec3(action.setVelocity), true);
    if (action.boost) applyVelocityChange(rb, toVec3(action.boost));
}

/** Builder services the game (or headless host) provides to `buildPrimitive`. */
export interface PrimitiveBuildHost extends ZoneScopeHost {
    zoneScope: ZoneScope;
    physicsWorld: {
        _createSimBody(
            type: 'fixed' | 'dynamic' | 'kinematic',
            pos: Vec3,
            rotation: Quat,
            collider: SimColliderSpec,
        ): ScopeBody;
        isStaticBatchingEnabled(): boolean;
        resolveStaticSurfacePreset(preset: string | undefined): unknown;
        queueStaticBoxBatch(pos: Vec3, rot: Quat, he: Vec3, color: RGB, preset: string | undefined, surface: unknown): void;
        createStaticMaterialInstance(color: RGB, preset: string | undefined, surface: unknown): unknown;
    };
    /** Creates a unit-cube renderable (or a stub when headless). */
    createPrimitiveRenderable?: ((materialInstance: unknown, halfExtents: Vec3) => unknown) | undefined;
    setEntityTransform?: ((entity: unknown, pose: Pose, halfExtents: Vec3) => void) | undefined;
}

/** Build one primitive into the host's world, registering it with `host.zoneScope`. */
export function buildPrimitive(host: PrimitiveBuildHost, zone: PrimitiveZone, offset?: Vec3): CompiledPrimitive {
    const compiled = compilePrimitive(zone, offset);
    const { body } = compiled;
    const scope = host.zoneScope;
    const pw = host.physicsWorld;

    if (compiled.effect) {
        // Gameplay primitives: a per-step effect, render-only pieces and, for a
        // solid magnet core, one static collider.
        scope.addEffect(compiled.effect);
        for (const v of compiled.visuals ?? []) renderEntity(host, v.pose, v.halfExtents, v.color, v.material);
        if (body.kind === 'fixed') {
            const collider: SimColliderSpec = { type: 'cuboid', halfExtents: body.halfExtents };
            scope.addBody(pw._createSimBody('fixed', body.pos, body.rot, collider));
            renderEntity(host, body, body.halfExtents, body.color, body.material);
        }
        return compiled;
    }

    if (body.kind === 'sensor') {
        // Triggers are evaluated by ZoneScope.tick (works in worker mode too),
        // so they need no collider; only the optional floor pad is rendered.
        scope.addTrigger(body, compiled.trigger!.on, compiled.trigger!.action);
        const padColor = compiled.trigger!.padColor;
        if (padColor) {
            const padHalf = { x: body.halfExtents.x, y: TRIGGER_PAD_HEIGHT / 2, z: body.halfExtents.z };
            const padPos = add(body.pos, quatRotateVec3(body.rot, { x: 0, y: -body.halfExtents.y + padHalf.y, z: 0 }));
            renderEntity(host, { pos: padPos, rot: body.rot }, padHalf, padColor, undefined);
        }
        return compiled;
    }

    const collider: SimColliderSpec = { type: 'cuboid', halfExtents: body.halfExtents };
    if (body.friction != null) collider.friction = body.friction;
    if (body.restitution != null) collider.restitution = body.restitution;
    const rb = scope.addBody(pw._createSimBody(body.kind, body.pos, body.rot, collider));

    if (body.kind === 'fixed') {
        if (pw.isStaticBatchingEnabled()) {
            // Batch resources are owned and destroyed by clearLevel's batch pass.
            const surfacePreset = pw.resolveStaticSurfacePreset(body.material);
            pw.queueStaticBoxBatch(body.pos, body.rot, body.halfExtents, body.color, body.material, surfacePreset);
        } else {
            renderEntity(host, body, body.halfExtents, body.color, body.material);
        }
        return compiled;
    }

    const entity = renderEntity(host, body, body.halfExtents, body.color, body.material);
    scope.addAnimated({ body: rb, entity, halfExtents: body.halfExtents, poseAt: compiled.poseAt! });
    return compiled;
}

function renderEntity(host: PrimitiveBuildHost, pose: Pose, halfExtents: Vec3, color: RGB, material: string | undefined): unknown {
    if (!host.createPrimitiveRenderable) return null;
    const pw = host.physicsWorld;
    const surfacePreset = pw.resolveStaticSurfacePreset(material);
    const mi = host.zoneScope.addMaterialInstance(pw.createStaticMaterialInstance(color, material, surfacePreset));
    const entity = host.zoneScope.addEntity(host.createPrimitiveRenderable(mi, halfExtents));
    host.setEntityTransform?.(entity, pose, halfExtents);
    return entity;
}
