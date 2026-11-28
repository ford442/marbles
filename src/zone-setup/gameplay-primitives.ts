/**
 * The gameplay primitives `boost_pad | teleporter | magnet | rail`: compile
 * (pure) and their per-step effects, run by `ZoneScope.tick`. A lazy chunk,
 * loaded by `preloadZoneModules` for a level that uses one (like factory
 * zones), so levels without them don't download it.
 *
 * Effects touch a marble only through `+ − × ÷ sqrt` and the pinned
 * `SimKernels` (MarblePhysics `computeForceField`, `closestPointOnSegment`,
 * `computeSpringForce`), so ranked runs replay them bit for bit on the server.
 */
import {
    TRIGGER_PAD_HEIGHT, add, halfOf, length, lerp, pointInBody, registerGameplayPrimitives, rotationFromSpec, sub, toVec3,
    type CompiledBody, type CompiledPrimitive, type CompiledVisual, type EffectEntry, type GameplayPrimitiveZone, type Pose,
    type RGB, type ScopeBody, type ScopeMarble, type Volume, type ZoneScopeHost,
} from './primitives.ts';
import type { BoostPadZone, MagnetZone, RailZone, TeleporterZone } from '../types/generated/map-schema.ts';
import { quatFromYawPitchRoll, quatRotateVec3, type Quat, type Vec3 } from '../math.ts';
import { applyVelocityChange } from '../game/systems/body-impulse.ts';
import { getSimKernels, type SimKernels } from '../wasm-bridge.js';

// Defaults (documented in assets/schemas/map-schema.json).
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
function runEffect(fx: EffectEntry, marble: ScopeMarble, host: ZoneScopeHost, dt: number, time: number): void {
    const kernels: SimKernels = host.simKernels ?? getSimKernels();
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

function compile(zone: GameplayPrimitiveZone, offset: Vec3): CompiledPrimitive {
    switch (zone.type) {
        case 'boost_pad': return compileBoostPad(zone, offset);
        case 'teleporter': return compileTeleporter(zone, offset);
        case 'magnet': return compileMagnet(zone, offset);
        case 'rail': return compileRail(zone, offset);
        default: {
            const unknown: never = zone;
            throw new Error(`[primitives] unknown gameplay primitive ${(unknown as { type?: string }).type}`);
        }
    }
}

registerGameplayPrimitives({ compile, runEffect });
