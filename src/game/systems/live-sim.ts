/**
 * The live game's sim: `createSim` over the game's own Rapier world, with
 * every marble of the level (player, rivals, stress ballast) as a player.
 *
 * `game.sim` is built when a level's marbles exist and dropped when the level
 * is cleared. Each fixed step the frame loop (`game-loop/sync.ts`) hands it the
 * local player's command (`game.playerCommands`); the rules' events land in
 * `game.simEvents`, which `checkGameLogic` turns into score, audio, HUD and
 * effects. During a ranked run the run's own sim (in its own world) is the
 * active one instead and the game's is not stepped.
 */
import RAPIER from '@dimforge/rapier3d-compat';
import { createSim, type Sim, type SimEnvironment, type SimEvent } from '../../sim/sim.ts';
import { SIM_STEP } from '../../sim/tuning.ts';
import type { SimCommand } from '../../sim/command.ts';
import type { SimCheckpoint, SimLevel, SimMarble, SimQueries } from '../../sim/types.ts';
import type { RankedRunHandle } from '../ranked/ranked-mode.ts';

interface LiveMarble extends SimMarble {
    scale: number;
}

/** What the live sim reads on the game. */
export interface LiveSimHost {
    readonly world: SimEnvironment['world'];
    readonly physicsWorld: { step(): void };
    readonly physicsQueries: SimQueries;
    readonly physicsClock?: { readonly step: number } | null;
    readonly checkpoints: ReadonlyArray<SimCheckpoint>;
    readonly marbles: ReadonlyArray<LiveMarble>;
}

/**
 * The live level as a sim environment: the game's world and queries (worker
 * proxies under the worker backend), and `PhysicsWorld.step` for one fixed
 * step. Level behaviours still tick per frame in the game loop (phase 2 moves
 * them into the sim), so this environment can't be snapshotted.
 */
export function liveSimEnvironment(game: LiveSimHost): SimEnvironment {
    return {
        get world() { return game.world; },
        get queries() { return game.physicsQueries; },
        get checkpoints() { return game.checkpoints; },
        advance: () => game.physicsWorld.step(),
        snapshotBlocker: () => 'the live level ticks its behaviours outside the sim',
    };
}

/** Build the sim for the level just loaded; `game.marbles` is its roster. */
export function createLiveSim(game: LiveSimHost, level: SimLevel): Sim {
    return createSim({
        rapier: RAPIER,
        level,
        env: liveSimEnvironment(game),
        dt: game.physicsClock?.step ?? SIM_STEP,
        players: game.marbles.map((marble) => ({ marble, radius: () => marble.scale * 0.5 || 0.5 })),
    });
}

/** What finding the local player's sim needs on the game. */
export interface ActiveSimHost {
    sim?: Sim | null;
    rankedRun?: Pick<RankedRunHandle, 'active' | 'sim'> | null;
    playerMarble: object | null;
}

/** The sim that owns the player's physics now: a ranked run's, else the level's. */
export function activeSim(game: ActiveSimHost): Sim | null {
    return game.rankedRun?.active ? game.rankedRun.sim : game.sim ?? null;
}

/** The local player's index in `sim` (a ranked run has only the player), or -1. */
export function localPlayerIndex(game: ActiveSimHost, sim: Sim): number {
    if (game.rankedRun?.active && sim === game.rankedRun.sim) return 0;
    const marble = game.playerMarble;
    return marble ? sim.players.findIndex((p) => p.marble === marble) : -1;
}

/** The local player's marble is on the ground, by the sim's probe in the sim's world. */
export function localPlayerGrounded(game: ActiveSimHost): boolean {
    const sim = activeSim(game);
    if (!sim) return false;
    const index = localPlayerIndex(game, sim);
    return index >= 0 && sim.isGrounded(index);
}

/** `cmd` at the local player's slot of `sim`'s command array (`out`, reused). */
export function localCommands(
    game: ActiveSimHost,
    sim: Sim,
    cmd: SimCommand,
    out: Array<SimCommand | undefined> = [],
): Array<SimCommand | undefined> {
    out.length = 0;
    const index = localPlayerIndex(game, sim);
    if (index >= 0) out[index] = cmd;
    return out;
}

/** Power-up multipliers for the local player (speed / jump power-ups double them). */
export function setLocalBoosts(game: ActiveSimHost, sim: Sim, moveBoost: number, jumpBoost: number): void {
    const index = localPlayerIndex(game, sim);
    for (const p of sim.players) {
        p.moveBoost = p.index === index ? moveBoost : 1;
        p.jumpBoost = p.index === index ? jumpBoost : 1;
    }
}

/** The game's event buffer, created on first use. */
export function simEventBuffer(game: { simEvents?: SimEvent[] }): SimEvent[] {
    return (game.simEvents ??= []);
}
