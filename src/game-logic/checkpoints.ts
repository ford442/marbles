import { audio } from '../audio/audio-engine.ts';
import type { EngineContext } from '../types/engine-context.ts';
import type { FrameState } from '../types/frame-host.ts';
import type { MarbleObject } from '../types/game-state.ts';
import type { Vec3 } from '../types/geometry.ts';
import type { Checkpoint } from '../types/world-objects.ts';
import type { GameLogicTricks } from './tricks.ts';

/** What `GameLogicCheckpoints` uses on the game. */
export type GameLogicCheckpointsHost =
    & Pick<EngineContext, 'Filament' | 'engine' | 'effectPool'>
    & Pick<FrameState, 'levelStartTime'>
    & Pick<GameLogicTricks, 'showTrickMessage'>
    & Pick<GameLogicCheckpoints, 'triggerCheckpointFlash' | 'createCheckpointParticles' | 'createCheckpointRing'>;

export class GameLogicCheckpoints {
    declare game: GameLogicCheckpointsHost;

    constructor(game: GameLogicCheckpointsHost) {
        this.game = game;
    }

    /**
     * Light up a checkpoint the sim reported `marble` reached (the sim already
     * moved the marble's respawn point there; src/sim/sim.ts). Once per level.
     */
    activateCheckpoint(checkpoint: Checkpoint, marble: MarbleObject): void {
        if (checkpoint.activated) return
        
        checkpoint.activated = true
        
        if (checkpoint.matInstance) {
            checkpoint.matInstance.setColor3Parameter('baseColor', this.game.Filament.RgbType.sRGB, [1.0, 0.9, 0.0])
            checkpoint.matInstance.setFloatParameter('roughness', 0.2)
        }
        
        if (checkpoint.lightEntity) {
            const lightManager = this.game.engine.getLightManager()
            const lightInst = lightManager.getInstance(checkpoint.lightEntity)
            lightManager.setIntensity(lightInst, 50000.0)
            lightManager.setColor(lightInst, [0.0, 1.0, 0.5])
        }
        
        this.game.triggerCheckpointFlash()
        this.game.createCheckpointParticles(checkpoint.pos)
        this.game.createCheckpointRing(checkpoint.pos)
        
        if (audio.playAbility) {
            audio.playAbility('goal', checkpoint.pos)
        } else {
            audio.playGoal(checkpoint.pos)
        }
        
        if (this.game.levelStartTime) {
            const splitTimeMs = Date.now() - this.game.levelStartTime;
            const splitTimeSec = (splitTimeMs / 1000).toFixed(2);
            this.game.showTrickMessage(`Checkpoint! Split: ${splitTimeSec}s`, '#00ff00');
        }

        console.log(`[GAME] Checkpoint activated by ${marble.name || 'marble'}!`)
    }
    
    triggerCheckpointFlash(): void {
        const flashOverlay = document.getElementById('checkpoint-flash-overlay')
        if (!flashOverlay) return
        
        flashOverlay.style.opacity = '0.8'
        flashOverlay.style.transition = 'none'
        flashOverlay.getBoundingClientRect()
        flashOverlay.style.transition = 'opacity 250ms ease-out'
        flashOverlay.style.opacity = '0'
    }
    
    createCheckpointParticles(pos: Vec3): void {
        const requested = 35 + Math.floor(Math.random() * 15)
        const particleCount = this.game.effectPool?.budget.getVisualBurstCount(requested) ?? requested
        
        for (let i = 0; i < particleCount; i++) {
            const hue = Math.random()
            const r = 0.0
            const g = 0.6 + hue * 0.4
            const b = 0.8 + hue * 0.2

            const angle = Math.random() * Math.PI * 2
            const spread = Math.random() * 0.5
            const upwardSpeed = 3.0 + Math.random() * 4.0

            this.game.effectPool?.spawnVisualParticle({
                color: [r, g, b],
                roughness: 0.3,
                spawnTime: Date.now(),
                pos: {
                    x: pos.x + (Math.random() - 0.5) * 2,
                    y: pos.y + (Math.random() - 0.5),
                    z: pos.z + (Math.random() - 0.5) * 2
                },
                vel: {
                    x: Math.cos(angle) * spread,
                    y: upwardSpeed,
                    z: Math.sin(angle) * spread
                },
                duration: 1000 + Math.random() * 1000,
                scale: 1.0,
                isCheckpointParticle: true
            })
        }
    }
    
    createCheckpointRing(pos: Vec3): void {
        this.game.effectPool?.spawnVisualParticle({
            color: [0.0, 0.9, 1.0],
            roughness: 0.2,
            spawnTime: Date.now(),
            pos: { x: pos.x, y: pos.y, z: pos.z },
            vel: { x: 0, y: 0, z: 0 },
            duration: 1000,
            scale: 1.0,
            isCheckpointRing: true,
            startRadius: 1.0,
            maxRadius: 8.0
        })
    }
}
