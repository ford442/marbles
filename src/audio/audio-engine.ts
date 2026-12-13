/**
 * Marble Audio System - Procedural Clink Synthesis & Audio Pipeline Orchestrator
 * Uses Web Audio API for zero-dependency, high-performance sound generation.
 */

import { VoicePool } from './voice-pool.ts';
import { loadSoundBank, getSoundDef, getSynthesisProfile, resolveSynthesisProfile, soundProperties } from './sound-bank.ts';
import { resolveCollisionSound } from './collision-matrix.ts';
import { MusicManager } from './music-manager.ts';
import { synthesizeSurfaceHit } from './surface-synth.ts';
import {
    synthesizeClink,
    synthesizeBoost,
    synthesizeThud,
    synthesizeGoal,
    synthesizeCollect,
    synthesizeJump,
    synthesizeTrick,
    synthesizeStomp,
} from './procedural-sfx.ts';
import { RollingSoundManager } from './rolling-sound.ts';
import { playSpatialBuffer } from './spatial-audio.ts';
import { ReverbZoneManager } from './reverb-zones.ts';

import type { RigidBody } from '@dimforge/rapier3d-compat';
import type { SoundDef, SoundBankSource } from './sound-bank.ts';
import type { CollisionMatrix } from './collision-matrix.ts';
import type { RollingSound } from './rolling-sound.ts';
import type { ReverbConfig } from './reverb-zones.ts';
import type { SpatialPlayOptions } from './spatial-audio.ts';

export type AudioPosition = { x: number; y: number; z: number };
export type AbilitySoundId = 'bomb' | 'missile' | 'blink' | 'teleport' | 'emp' | 'jump' | 'goal';

/** Options for `MarbleAudio.playCollision`. */
export interface CollisionSoundOptions {
    velocity: number;
    radius?: number;
    marbleMaterial?: string;
    surfaceMaterial?: string;
    id?: string;
    position?: AudioPosition | null;
    dopplerRate?: number;
}

/**
 * `AudioContext` constructor, falling back to the prefixed one on old Safari.
 */
function getAudioContextCtor(): typeof AudioContext | undefined {
    const w: typeof globalThis & { webkitAudioContext?: typeof AudioContext } = window;
    return w.AudioContext || w.webkitAudioContext;
}

const ABILITY_SOUND_IDS: Readonly<Record<AbilitySoundId, string>> = {
    bomb: 'ability_bomb',
    missile: 'ability_missile',
    blink: 'ability_blink',
    teleport: 'ability_blink',
    emp: 'ability_bomb',
    jump: 'ability_blink',
    goal: 'goal_chime',
};

export class MarbleAudio {
    ctx: AudioContext | null = null;
    enabled = false;
    /** Prevent audio spam. */
    cooldowns = new Map<string, number>();
    masterGain: GainNode | null = null;
    /** Created by `init()`. */
    masterFilter: BiquadFilterNode | null = null;
    muted = false;
    _volume = 0.4; // Default volume

    // Volume controls for different audio categories
    _masterVolume = 0.8;
    _sfxVolume = 0.7;
    _musicVolume = 0.5;

    /** Rapier body handle → surface material. */
    materialTypes = new Map<number, string>();

    voicePool = new VoicePool(28);
    soundDefs: Map<string, SoundDef> | null = null;
    soundBuffers: Map<string, AudioBuffer> | null = null;
    collisionMatrix: CollisionMatrix | null = null;
    sfxGain: GainNode | null = null;
    musicGain: GainNode | null = null;
    musicManager: MusicManager | null = null;
    rollingManager = new RollingSoundManager();
    _paused = false;
    _focusActive = false;
    _savedMasterVolume: number | null = null;
    reverbZones = new ReverbZoneManager();

    /** SFX output bus */
    get sfxBus(): GainNode | null {
        return this.sfxGain || this.masterGain;
    }

    get rollingSounds(): Map<string, RollingSound> {
        return this.rollingManager.sounds;
    }

    set rollingSounds(val: Map<string, RollingSound>) {
        if (this.rollingManager) {
            this.rollingManager.sounds = val;
        }
    }

    /**
     * Register a physics body with a material type for collision sounds
     * @param body The physics body
     * @param material 'wood', 'metal', 'concrete', 'glass'
     */
    registerBodyMaterial(body: RigidBody, material = 'wood') {
        if (body && body.handle !== undefined) {
            this.materialTypes.set(body.handle, material);
        }
    }

    /**
     * Get material type for a body
     * @param handle Body handle from Rapier
     * @returns Material type
     */
    getMaterial(handle: number): string {
        return this.materialTypes.get(handle) || 'wood';
    }

    /**
     * Initialize the audio context (must be called after user interaction)
     */
    init() {
        if (this.ctx) return;

        const AudioContextCtor = getAudioContextCtor();
        if (!AudioContextCtor) {
            console.warn('[Audio] Web Audio API not supported');
            return;
        }

        const ctx = new AudioContextCtor();
        this.ctx = ctx;
        const masterGain = ctx.createGain();
        this.masterGain = masterGain;
        masterGain.gain.value = this._volume * this._masterVolume;

        // Master filter for focus effect
        const masterFilter = ctx.createBiquadFilter();
        this.masterFilter = masterFilter;
        masterFilter.type = 'lowpass';
        masterFilter.frequency.value = 20000; // Default open
        masterFilter.Q.value = 1;

        masterGain.connect(masterFilter);
        masterFilter.connect(ctx.destination);

        const sfxGain = ctx.createGain();
        const musicGain = ctx.createGain();
        this.sfxGain = sfxGain;
        this.musicGain = musicGain;
        sfxGain.gain.value = this._sfxVolume;
        musicGain.gain.value = this._musicVolume;
        sfxGain.connect(masterFilter);
        musicGain.connect(masterFilter);

        // Parallel wet send for per-zone convolution reverb. The dry path
        // above (sfxGain -> masterFilter) is untouched; this send starts
        // silent and is only opened while the listener is inside a zone
        // with a `reverb` config (see ReverbZoneManager).
        this.reverbZones.attach(ctx, sfxGain, masterFilter);

        this.musicManager = new MusicManager(ctx, musicGain);
        this.enabled = true;

        console.log('[Audio] Audio context initialized');
    }

    /**
     * Set focus mode audio effect (muffled sound)
     */
    setFocus(active: boolean) {
        if (!this.masterFilter || !this.ctx) return;
        this._focusActive = !!active;

        const t = this.ctx.currentTime;
        const targetFreq = active ? 400 : 20000;
        try {
            this.masterFilter.frequency.setTargetAtTime(targetFreq, t, 0.1);
        } catch {
            this.masterFilter.frequency.value = targetFreq;
        }

        this._applySfxDuck();
    }

    /**
     * Pause duck — lowers SFX without destroying saved master volume.
     */
    setPaused(paused: boolean) {
        this._paused = !!paused;
        this._applySfxDuck();
        if (this.musicManager) {
            this.musicManager.setEnabled(!this._paused);
        }
    }

    _applySfxDuck() {
        if (!this.sfxGain || !this.ctx) return;
        let mult = this._sfxVolume;
        if (this._paused) mult *= 0.2;
        if (this._focusActive) mult *= 0.65;
        this.sfxGain.gain.setTargetAtTime(mult, this.ctx.currentTime, 0.08);
    }

    /**
     * Resume audio context (needed for browsers that suspend it)
     */
    resume() {
        if (this.ctx && this.ctx.state === 'suspended') {
            this.ctx.resume();
        }
    }

    /**
     * Generate a marble clink sound
     * @param velocity Impact velocity (0-20)
     * @param radius Marble radius (0.3-0.8) - affects pitch
     * @param id Marble identifier for cooldown tracking
     * @param dopplerRate Playback-rate multiplier from relative marble/camera motion
     */
    playClink(velocity: number, radius: number = 0.5, id: string = 'default', dopplerRate: number = 1) {
        if (!this.enabled || !this.ctx) return;
        synthesizeClink(this.ctx, this.sfxBus, this.cooldowns, velocity, radius, id, dopplerRate);
    }

    /**
     * Play a boost sound (synth sweep)
     */
    playBoost() {
        if (!this.enabled || !this.ctx) return;
        synthesizeBoost(this.ctx, this.sfxBus, this.masterGain);
    }

    /**
     * Play a wall/floor hit sound (deeper, thuddier)
     * @param velocity Impact velocity
     * @param material 'wood', 'metal', 'concrete'
     */
    playThud(velocity: number, material = 'wood') {
        if (!this.enabled || !this.ctx) return;
        synthesizeThud(this.ctx, this.sfxBus, velocity, material);
    }

    /**
     * Play goal completion sound (pleasant chime)
     */
    playGoal(position: AudioPosition | null = null) {
        if (!this.enabled || !this.ctx) return;
        synthesizeGoal(this.ctx, this.sfxBus, position);
    }

    /**
     * Play collect sound (short high chime)
     */
    playCollect() {
        if (!this.enabled || !this.ctx) return;
        synthesizeCollect(this.ctx, this.sfxBus);
    }

    /**
     * Play a jump sound
     */
    playJump() {
        if (!this.enabled || !this.ctx) return;
        synthesizeJump(this.ctx, this.sfxBus);
    }

    /**
     * Set master volume
     * @param vol 0.0 to 1.0
     */
    setVolume(vol: number) {
        this._volume = Math.max(0, Math.min(1, vol));
        if (this.masterGain && !this.muted) {
            this.masterGain.gain.value = this._volume * this._masterVolume;
        }
    }

    /**
     * Set master volume (0.0 to 1.0)
     */
    setMasterVolume(vol: number) {
        this._masterVolume = Math.max(0, Math.min(1, vol));
        this.updateGain();
    }

    /**
     * Set SFX volume (0.0 to 1.0)
     */
    setSFXVolume(vol: number) {
        this._sfxVolume = Math.max(0, Math.min(1, vol));
        this._applySfxDuck();
    }

    /**
     * Set music volume (0.0 to 1.0)
     */
    setMusicVolume(vol: number) {
        this._musicVolume = Math.max(0, Math.min(1, vol));
        if (this.musicGain && this.ctx) {
            this.musicGain.gain.setTargetAtTime(this._musicVolume, this.ctx.currentTime, 0.05);
        }
        this.musicManager?.setVolume(this._musicVolume);
    }

    /**
     * Update master gain based on current volumes
     */
    updateGain() {
        if (this.masterGain && !this.muted) {
            this.masterGain.gain.value = this._volume * this._masterVolume;
        }
    }

    /**
     * Toggle mute state
     * @returns New mute state
     */
    toggleMute(): boolean {
        this.muted = !this.muted;
        if (this.masterGain) {
            this.masterGain.gain.value = this.muted ? 0 : (this._volume || 0.4) * this._masterVolume;
        }
        return this.muted;
    }

    /**
     * Load sound bank + collision matrix from AssetRegistry (call after registry boot).
     */
    async loadFromRegistry(registry: SoundBankSource | null | undefined) {
        if (!registry) return;
        try {
            const bank = await loadSoundBank(registry);
            this.soundDefs = bank.sounds;
            this.soundBuffers = bank.buffers;
            this.collisionMatrix = bank.matrix;
            console.log(`[Audio] Sound bank loaded (${bank.sounds.size} defs, ${bank.buffers.size} buffers)`);
        } catch (error) {
            console.warn('[Audio] Sound bank load failed:', error);
        }
    }

    setListenerPosition(x: number, y: number, z: number) {
        if (!this.ctx?.listener?.positionX) return;
        // setTargetAtTime throws on NaN/Infinity, which would kill the frame loop.
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
        const t = this.ctx.currentTime;
        this.ctx.listener.positionX.setTargetAtTime(x, t, 0.05);
        this.ctx.listener.positionY.setTargetAtTime(y, t, 0.05);
        this.ctx.listener.positionZ.setTargetAtTime(z, t, 0.05);
    }

    /**
     * Register a spherical convolution-reverb trigger volume. The listener
     * must be within `radius` of `center` for `config` (decay/wetMix/preDelay)
     * to apply.
     */
    registerReverbZone(center: AudioPosition, radius: number, config: ReverbConfig) {
        this.reverbZones.registerZone(center, radius, config);
    }

    /**
     * Re-evaluate which reverb zone (if any) the listener is inside and
     * crossfade the wet send accordingly. Call once per frame with the
     * camera/listener position.
     */
    updateReverbZone(x: number, y: number, z: number) {
        this.reverbZones.update(x, y, z);
    }

    /** Drop all registered reverb zones (call on level unload). */
    clearReverbZones() {
        this.reverbZones.unregisterAll();
    }

    /**
     * Material-aware collision with pitch variance from sound bank / matrix.
     */
    playCollision({
        velocity,
        radius = 0.5,
        marbleMaterial = 'glass',
        surfaceMaterial = 'wood',
        id = 'collision',
        position = null,
        dopplerRate = 1,
    }: CollisionSoundOptions) {
        if (!this.enabled || !this.ctx || this.muted) return;

        const resolved = resolveCollisionSound(this.collisionMatrix, marbleMaterial, surfaceMaterial);
        const def = this.soundDefs ? getSoundDef(this.soundDefs, resolved.soundId) : null;
        const props = soundProperties(def);
        const profile = resolveSynthesisProfile(def, resolved.soundId);

        const now = performance.now();
        const lastPlayed = this.cooldowns.get(id) || 0;
        if (now - lastPlayed < props.cooldown * 1000) return;
        if (velocity < props.threshold) return;

        const pitch = resolved.pitchMin + Math.random() * (resolved.pitchMax - resolved.pitchMin);
        const buffer = this.soundBuffers?.get(resolved.soundId);

        if (buffer) {
            this._playBuffer(buffer, {
                volume: props.volume * this._sfxVolume,
                pitch,
                spatial: !!(props.spatial && position),
                position,
                maxDistance: props.maxDistance,
                id,
                dopplerRate,
            });
        } else {
            this._playSurfaceHitInternal(velocity, radius, profile, id, pitch * props.volume, dopplerRate);
        }

        this.cooldowns.set(id, now);
    }

    /**
     * Centralized ability one-shots.
     */
    playAbility(abilityId: AbilitySoundId, position: AudioPosition | null = null) {
        const soundId = ABILITY_SOUND_IDS[abilityId];
        if (!soundId) return this._playAbilityProcedural(abilityId, position);

        const def = this.soundDefs ? getSoundDef(this.soundDefs, soundId) : null;
        const props = soundProperties(def);
        const profile = getSynthesisProfile(def);
        const buffer = this.soundBuffers?.get(soundId);

        if (buffer) {
            this._playBuffer(buffer, {
                volume: props.volume,
                pitch: 1,
                spatial: !!(props.spatial && position),
                position,
                maxDistance: props.maxDistance,
                id: `ability-${abilityId}`,
            });
            return;
        }

        this._playAbilityProcedural(profile || abilityId, position);
    }

    /**
     * @param kind Ability id or the sound def's `synthesis.profile`.
     */
    _playAbilityProcedural(kind: string, position: AudioPosition | null) {
        switch (kind) {
            case 'stomp':
            case 'bomb':
            case 'emp':
                this.playStomp();
                break;
            case 'boost':
            case 'missile':
                this.playBoost();
                break;
            case 'goal':
                this.playGoal(position);
                break;
            case 'trick':
            case 'blink':
            case 'teleport':
                this.playTrick();
                break;
            case 'jump':
                this.playJump();
                break;
            default:
                this.playBoost();
        }
    }

    playTrick() {
        if (!this.enabled || !this.ctx) return;
        synthesizeTrick(this.ctx, this.sfxBus, this._sfxVolume);
    }

    playSpatialGoal(position: AudioPosition) {
        this.playGoal(position);
    }

    setChapterMusic(chapter: string | undefined) {
        if (!this.musicManager || this.muted) return;
        this.musicManager.setVolume(this._musicVolume);
        this.musicManager.crossfadeToChapter(chapter);
    }

    stopMusic() {
        this.musicManager?.stop();
    }

    _playBuffer(buffer: AudioBuffer, opts: SpatialPlayOptions) {
        playSpatialBuffer(this.ctx, this.sfxBus, this.voicePool, buffer, opts);
    }

    _playSurfaceHitInternal(velocity: number, radius: number, surfaceMaterial: string, id: string, volumeScale: number = 1, dopplerRate: number = 1) {
        const token = { id };
        if (!this.voicePool.tryAcquire(token)) return;
        try {
            this._synthesizeSurfaceHit(velocity, radius, surfaceMaterial, volumeScale, dopplerRate);
        } finally {
            setTimeout(() => this.voicePool.release(token), 350);
        }
    }

    /**
     * Play marble-to-surface collision sound
     * @param velocity Impact velocity (0-30)
     * @param radius Marble radius (affects pitch)
     * @param surfaceMaterial 'wood', 'metal', 'concrete', 'glass'
     * @param id Collision ID for cooldown
     * @param dopplerRate Playback-rate multiplier from relative marble/camera motion
     */
    playSurfaceHit(velocity: number, radius: number = 0.5, surfaceMaterial: string = 'wood', id: string = 'surface', dopplerRate: number = 1) {
        if (this.soundDefs) {
            this.playCollision({
                velocity,
                radius,
                marbleMaterial: 'glass',
                surfaceMaterial,
                id,
                dopplerRate,
            });
            return;
        }
        this._playSurfaceHitInternal(velocity, radius, surfaceMaterial, id, 1, dopplerRate);
    }

    _synthesizeSurfaceHit(velocity: number, radius: number, surfaceMaterial: string, volumeScale: number = 1, dopplerRate: number = 1) {
        if (!this.enabled || !this.ctx || this.muted) return;
        synthesizeSurfaceHit(this.ctx, this.sfxBus, velocity, radius, surfaceMaterial, volumeScale, dopplerRate);
    }

    /**
     * Start rolling sound for a marble
     * @param id Marble identifier
     * @param radius Marble radius (affects pitch)
     * @param surfaceMaterial 'wood', 'metal', 'concrete'
     */
    startRolling(id: string, radius: number = 0.5, surfaceMaterial: string = 'wood') {
        if (!this.enabled || !this.ctx || this.muted) return;
        this.rollingManager.startRolling(this.ctx, this.sfxBus, id, radius, surfaceMaterial);
    }

    /**
     * Update rolling sound based on marble velocity
     * @param id Marble identifier
     * @param velocity Current velocity
     * @param angularVel Angular velocity (for texture variation)
     * @param dopplerRate Playback-rate multiplier from relative marble/camera motion
     */
    updateRolling(id: string, velocity: number, angularVel: number = 0, dopplerRate: number = 1) {
        this.rollingManager.updateRolling(this.ctx, id, velocity, angularVel, dopplerRate);
    }

    /**
     * Stop rolling sound for a marble
     * @param id Marble identifier
     */
    stopRolling(id: string) {
        this.rollingManager.stopRolling(this.ctx, id);
    }

    /**
     * Stop all rolling sounds
     */
    stopAllRolling() {
        this.rollingManager.stopAllRolling(this.ctx);
    }

    /**
     * Play a heavy stomp impact sound
     */
    playStomp() {
        if (!this.enabled || !this.ctx) return;
        synthesizeStomp(this.ctx, this.sfxBus);
    }
}

// Singleton instance for easy importing
export const audio = new MarbleAudio();