/**
 * "Can this map be finished?" — the level-lab checks for an editor map, run
 * off the main thread by autopilot-worker.ts before publishing:
 *
 *   1. static checks (finite bodies, ground under spawn, supported goals, bounds)
 *   2. the no-input reachability smoke
 *   3. the greedy autopilot (level-lab `--greedy`), from the spawn or from a
 *      chosen point ("playtest from here")
 *   4. when the autopilot finishes from the real spawn, its inputs replayed as
 *      a ranked input track under RunSim, so the track is exactly what the
 *      server's verifier will replay: the map's publish solution.
 *
 * A failed autopilot doesn't make a map unwinnable (the greedy solver only
 * drives straight at the goal); the author can then record a solution by
 * finishing a playtest.
 */
import { mapToRuntimeLevel } from '../levels/map-normalize.js';
import { buildHeadlessLevel } from '../game/headless/headless-level.js';
import { greedySolve, reachabilitySmoke, staticChecks } from '../game/headless/level-checks.js';
import { buildRunWorld } from '../game/ranked/run-world.ts';
import { RunSim } from '../game/ranked/run-sim.ts';
import { encodeInputTrackString, trackFromSolution, trackSteps, trimTrack } from '../game/ranked/input-track.ts';
import { marblesInfo } from '../marbles_data.js';
import type { MapDefinition, RuntimeLevel } from '../types/map.ts';
import type { Vec3 } from '../types/geometry.ts';

export interface AutopilotReport {
    staticProblems: string[];
    smokeProblems: string[];
    /** The greedy autopilot reached the goal. */
    solved: boolean;
    timeSec: number;
    /** Why the map couldn't be solved (or the solution couldn't be used). */
    reason: string | null;
    /** Publish solution (`m3i1:`), only when solved from the map's own spawn. */
    track: string | null;
    steps: number;
    marbleId: string;
    from: Vec3 | null;
}

export interface AutopilotOptions {
    /** Start here instead of the map's spawn ("playtest from here"). */
    from?: Vec3 | null;
    marbleId?: string;
    /** Autopilot step budget (default 3600 = 60 s). */
    maxSteps?: number;
}

export async function checkMapWinnable(mapDef: MapDefinition, options: AutopilotOptions = {}): Promise<AutopilotReport> {
    const marbleId = options.marbleId ?? 'classic_red';
    const from = options.from ?? null;
    const base = mapToRuntimeLevel(mapDef, 'json');
    const level: RuntimeLevel = from ? { ...base, spawn: { ...from } } : base;
    const report: AutopilotReport = {
        staticProblems: [], smokeProblems: [], solved: false, timeSec: 0, reason: null, track: null, steps: 0, marbleId, from,
    };

    report.staticProblems = staticChecks(await buildHeadlessLevel(level), level);
    report.smokeProblems = reachabilitySmoke(await buildHeadlessLevel(level), level).problems;
    if (!level.goals?.length) {
        report.reason = 'the map has no goal';
        return report;
    }

    const auto = greedySolve(await buildHeadlessLevel(level), level, { maxSteps: options.maxSteps ?? 3600, yawStepDeg: 5 });
    report.solved = auto.reached;
    report.timeSec = auto.timeSec;
    if (!auto.reached) {
        const p = auto.final;
        report.reason = `the autopilot didn't reach the goal (stopped at ${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)}). `
            + 'The greedy solver drives straight at the goal, so finish a playtest to record a solution instead.';
        return report;
    }
    if (from) return report;

    // The same route as a ranked track, replayed under the verifier's rules.
    const info = marblesInfo.find((m) => m.id === marbleId) ?? marblesInfo[0]!;
    const world = await buildRunWorld(base, info);
    const sim = new RunSim(world.host, world.marble, base);
    const track = trackFromSolution(auto.inputs, info.id, world.worldHash, world.kernels.backend);
    for (const input of trackSteps(track)) {
        sim.step(input);
        if (sim.done) break;
    }
    if (!sim.finished) {
        report.reason = 'the autopilot route finished in the harness but not under ranked rules (all goals, respawns); finish a playtest to record a solution';
        return report;
    }
    report.track = encodeInputTrackString(trimTrack(track, sim.steps));
    report.steps = sim.steps;
    report.timeSec = sim.timeSec;
    return report;
}
