/**
 * The movement half of the networked input bitfield (`input-bitfield.js`):
 * which key each of bits 0–7 is, and the sim movement keys they hold. Its own
 * module (no ability registry import) so `PhysicsWorld` can read it.
 */
import { KEY_BACK, KEY_FORWARD, KEY_LEFT, KEY_RIGHT } from '../../sim/command.ts';

/** Movement keys in bit order [0:7]. */
export const MOVEMENT_KEY_CODES: readonly string[] = Object.freeze([
    'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
    'KeyW', 'KeyS', 'KeyA', 'KeyD',
]);

/** The sim key (src/sim/command.ts) each movement bit holds: arrows and WASD alike. */
const SIM_KEY_OF_BIT: readonly number[] = [
    KEY_FORWARD, KEY_BACK, KEY_LEFT, KEY_RIGHT,
    KEY_FORWARD, KEY_BACK, KEY_LEFT, KEY_RIGHT,
];

/** KEY_* bits held in an input bitfield's movement bits. */
export function simKeysFromInputBits(bits: number): number {
    let keys = 0;
    for (let i = 0; i < SIM_KEY_OF_BIT.length; i++) {
        if (bits & (1 << i)) keys |= SIM_KEY_OF_BIT[i]!;
    }
    return keys;
}
