/**
 * Public surface of the deterministic sim (docs/architecture/sim.md).
 * Everything under src/sim/ is pure TypeScript: no DOM, no Filament, no wall
 * clock, no `Math.random`.
 */
export { createSim, Sim, SimPlayer } from './sim.ts';
export type {
    SimEnvironment, SimEvent, SimOptions, SimPlayerInit, SimRapier, SimSnapshot, SimWorld,
} from './sim.ts';
export {
    JUMP_CHARGE_PER_STEP, JUMP_CHARGE_STEPS, KEY_BACK, KEY_FORWARD, KEY_LEFT, KEY_MASK, KEY_RIGHT, NO_COMMAND,
    jumpChargeFromByte, quantizeJumpCharge, solutionSegmentCommand,
} from './command.ts';
export type { SimCommand, SolutionSegment } from './command.ts';
export {
    YAW_UNITS, radiansFromYawUnits, wrapYawUnits, yawSinCos, yawUnitsFromDegrees, yawUnitsFromRadians,
} from './det-trig.ts';
export { applyMovement, moveImpulsePerStep, movementImpulse } from './movement.ts';
export { applyGroundJump, groundJumpDv } from './jump.ts';
export { SPAWN_SLOTS, createMarbleBody, marbleBodySpec, spawnPosition } from './spawn.ts';
export type { MarbleBodySpec, SimMarbleInfo, SimRapierDescs } from './spawn.ts';
export { insideGoal, isFiniteVec, isGrounded, touchesCheckpoint } from './rules.ts';
export { SimRng, seededRandom } from './rng.ts';
export { Fingerprint } from './hash.ts';
export { applyAcceleration, applyVelocityChange } from './body.ts';
export type { ImpulseBody } from './body.ts';
export * from './tuning.ts';
export type {
    GoalRange, SimBody, SimCheckpoint, SimGoal, SimKernelTag, SimLevel, SimMarble, SimQueries, Vec3,
} from './types.ts';
