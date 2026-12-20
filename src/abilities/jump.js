// @ts-check
/**
 * Jump (registry `jump`, held on Space). On the ground, press starts a charge
 * and release queues the charged jump as the next sim command
 * (game/input/player-commands.ts); the sim applies it (src/sim/jump.ts) and
 * its `jump` event plays the sound (game-logic/core.ts). Airborne, press
 * launches off a wall or fires the double jump: those are abilities, not yet
 * sim commands, so a ranked run (which records only sim commands) skips them.
 */
import { audio } from '../audio/audio-engine.ts';
import { applyVelocityChange } from '../sim/body.ts';
import { WALL_LAUNCH_DV } from '../sim/tuning.ts';
import { localPlayerGrounded } from '../game/systems/live-sim.ts';

/** @param {import('./hook-host.ts').JumpHost} game */
export function pressJump(game) {
    if (!game.playerMarble) return
    if (localPlayerGrounded(game)) {
        game.playerCommands.beginJumpCharge()
        game.hasDoubleJumped = false
        return
    }
    if (game.rankedRun?.active) return
    const wallContact = game.getWallContact(game.playerMarble)
    if (wallContact) {
        const rb = game.playerMarble.rigidBody
        const linvel = rb.linvel()
        rb.setLinvel({ x: linvel.x, y: 0, z: linvel.z }, true)

        const gravityDir = rb.gravityScale() < 0 ? -1 : 1
        const { up, push, forward } = WALL_LAUNCH_DV
        const forwardX = Math.sin(game.aimYaw)
        const forwardZ = Math.cos(game.aimYaw)

        applyVelocityChange(rb, {
            x: wallContact.normal.x * push + forwardX * forward,
            y: up * gravityDir,
            z: wallContact.normal.z * push + forwardZ * forward,
        })

        game.jumpCount = 1
        game.hasDoubleJumped = false
        audio.playJump()
        if (typeof game.awardTrickPoints === 'function') game.awardTrickPoints('Wall Launch!', 75, '#ff00ff')
    } else if (!game.hasDoubleJumped && game.abilitySystem?.isEnabled('doublejump')) {
        if (typeof game.executeDoubleJump === 'function') {
            game.executeDoubleJump()
        }
        // (A cyan "double jump burst" used to be requested here through
        // `particleSystem.createEmitter`, which ParticleSystem has never had,
        // so it never ran; removed while typing. `emitParticles` is the API.)
    }
}

/** @param {import('./hook-host.ts').JumpHost} game */
export function releaseJump(game) {
    game.playerCommands.releaseJumpCharge()
    game.isChargingJump = false
    game.jumpCharge = 0
    if (game.jumpBarEl) game.jumpBarEl.style.width = '0%'
}
