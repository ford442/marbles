/**
 * A headless level as a sim environment (src/sim/): the world ranked runs, the
 * server verifier, the level harness and the editor autopilot step. One fixed
 * step is `advanceSimStep` (legacy platforms → v2 primitives → Rapier).
 *
 * Snapshots: the Rapier world carries every body; this adds the level's sim
 * time, zone-scope time and legacy platform angles, and re-points the body
 * lists stepping reads at a restored world. Trigger volumes and gameplay
 * effects keep per-marble latch state outside the world, so a level with any
 * refuses to snapshot until those behaviours are sim state (phase 2).
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import { advanceSimStep, type HeadlessLevel } from './headless-level.js';
import type { SimCheckpoint, SimEnvironment } from '../../sim/index.ts';

/** A headless level plus the grouped-state lists the sim and the run read. */
export type HeadlessSimHost = HeadlessLevel & {
    checkpoints: SimCheckpoint[];
    dynamicObjects: Array<{ rigidBody: RAPIER.RigidBody }>;
};

interface HeadlessEnvState {
    simTime: number;
    zoneTime: number;
    angles: number[];
}

type Handled = { readonly handle: number };

export function headlessSimEnvironment(host: HeadlessSimHost): SimEnvironment {
    return {
        get world() {
            return host.world;
        },
        queries: host.physicsQueries,
        get checkpoints() {
            return host.checkpoints;
        },
        advance(dt: number): void {
            advanceSimStep(host, dt);
        },
        saveState(): HeadlessEnvState {
            return {
                simTime: host.simTime,
                zoneTime: host.zoneScope?.time ?? 0,
                angles: host.rotatingPlatforms.map((p) => p.angle),
            };
        },
        restoreState(world: RAPIER.World, state: unknown): void {
            const s = state as HeadlessEnvState;
            const body = (b: unknown): RAPIER.RigidBody => world.getRigidBody((b as Handled).handle);
            host.world = world;
            for (const m of host.marbles) {
                m.rigidBody = body(m.rigidBody);
                const withCollider = m as { collider?: Handled | null };
                if (withCollider.collider) withCollider.collider = world.getCollider(withCollider.collider.handle);
            }
            for (const p of host.movingPlatforms) p.rigidBody = body(p.rigidBody);
            host.rotatingPlatforms.forEach((p, i) => {
                p.rigidBody = body(p.rigidBody);
                p.angle = s.angles[i] ?? p.angle;
            });
            for (const o of host.dynamicObjects) o.rigidBody = body(o.rigidBody);
            const scope = host.zoneScope;
            if (scope) {
                for (const a of scope.animated) a.body = body(a.body);
                scope.time = s.zoneTime;
            }
            host.simTime = s.simTime;
        },
        snapshotBlocker(): string | null {
            const scope = host.zoneScope;
            const latched = (scope?.triggers.length ?? 0) + (scope?.effects.length ?? 0);
            return latched > 0
                ? `the level has ${latched} trigger / gameplay-primitive volume(s) whose per-marble state isn't snapshotted yet (phase 2)`
                : null;
        },
    };
}
