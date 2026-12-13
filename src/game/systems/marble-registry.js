// @ts-check
import RAPIER from '@dimforge/rapier3d-compat';
import { audio } from '../../audio/audio-engine.ts';
import { marblesInfo } from '../../marbles_data.js';
import {
    createMarbleMaterialInstance,
    applyMarbleMaterialPreset,
    MATERIAL_TIER,
} from '../../marble-material-tier.ts';
import { shouldUseMarbleProxyLight, LIGHT_OWNER } from '../../lighting-budget.ts';
import { extractMarbleMaterialFields } from './marble-material-fields.js';
import { getMarblePhysics } from '../../wasm-bridge.js';
import { releaseHover } from '../../abilities/hover.js';
import {
    getSelectedMarbleId,
    resolveSpawnRoster,
    selectMarble,
    SPAWN_SLOTS,
} from '../../marbles/selection.js';
import { mountMarblePicker } from '../../marbles/marble-picker.js';

/** @typedef {import('../../types/frame-host.ts').FrameState} FrameState */
/** @typedef {import('../../types/engine-context.ts').EngineContext} EngineContext */
/** @typedef {import('../../types/game-state.ts').MarbleObject} MarbleObject */
/** @typedef {import('../../marbles/selection.js').MarbleInfo} MarbleInfo */

/**
 * What `MarbleRegistry` reads and writes on the game: engine handles, the
 * marble / checkpoint / projectile lists, the per-life ability flags it
 * resets, the score / combo HUD, and the methods it calls on other slices.
 * @typedef {Pick<EngineContext,
 *     | 'world' | 'Filament' | 'engine' | 'scene' | 'material' | 'vb' | 'ib' | 'sphereVb' | 'sphereIb'
 *     | 'hasProceduralMaterial' | 'lightingBudget' | 'effectPool' | 'campaignProgress'
 *     | 'autoQualityGovernor' | 'marbleLodManager'>
 *   & Pick<FrameState,
 *     | 'marbles' | 'playerMarble' | 'currentMarbleIndex' | 'dynamicBodies' | 'dynamicObjects' | 'checkpoints'
 *     | 'currentLevel' | 'levelStartTime' | 'levelComplete' | '_cameraState' | 'baseFov' | 'currentFov'
 *     | 'score' | 'scoreEl' | 'combo' | 'comboTimer' | 'comboEl' | 'combobarContainerEl' | 'combobarEl'
 *     | 'selectedEl' | 'powerbarEl' | 'nearMisses' | 'adrenaline' | 'chameleonState' | 'flipActive' | 'jetpackActive'
 *     | 'aimYaw' | 'chargePower' | 'charging' | '_rewindHead' | '_rewindCount'
 *     | 'hoverActive' | 'hoverSavedGravity' | 'hoverEnergy' | 'maxHoverEnergy'
 *     | 'hasDoubleJumped' | 'jumpCount' | 'isChargingJump' | 'jumpCharge' | 'isChargingStomp' | 'isStomping'
 *     | 'isChargingDash' | 'dashCharge' | 'isChargingAirDash' | 'isGrappling' | 'grappleTargetBody'
 *     | 'portalA' | 'portalB' | 'activeMissiles' | 'activeBombs' | 'activeBlackHoles'>
 *   & Pick<import('../../types/frame-host.ts').FrameExtras, 'ghostReplay' | 'showTrickMessage' | 'rankedRun'>
 *   & Pick<import('../../types/settings.ts').SettingsContext, 'settings'>
 *   & Pick<import('./physics-world.ts').PhysicsWorldHost, 'physicsBackend'>
 *   & Pick<import('../../marble-lod.js').MarbleLodMeshHost, 'marbleLodMeshes'>
 *   & Pick<import('../../abilities/constructs.ts').AbilityConstructs, 'destroyPortal'>
 *   & Partial<Pick<import('../../game-logic/checkpoints.ts').GameLogicCheckpoints, 'triggerCheckpointFlash'>>
 *   & Partial<Pick<import('../../zone-setup/grapple.ts').ZoneSetupGrapple, 'cancelGrapple'>>
 *   & {
 *     physicsQueries: import('./physics-queries.ts').PhysicsQueries,
 *     levelLoader?: Pick<import('./level-loader.ts').LevelLoader, 'getLevel'>,
 *     activeMarbleLightEntity?: import('../../types/filament.ts').FilamentHandle | null,
 *   }} MarbleRegistryHost
 */

/** Upper bound for `?stressMarbles=N`. */
export const MAX_STRESS_MARBLES = 1000;

/**
 * Ballast marble count from `?stressMarbles=N` (dev only; 0 when absent).
 * @param {string} [search]
 * @returns {number}
 */
export function getStressMarbleCount(search = typeof window !== 'undefined' ? window.location.search : '') {
    const raw = new URLSearchParams(search).get('stressMarbles');
    if (raw === null) return 0;
    const n = raw === '' ? 500 : Math.floor(Number(raw));
    return Number.isFinite(n) ? Math.max(0, Math.min(MAX_STRESS_MARBLES, n)) : 0;
}

// Tuned for a musical pitch shift rather than a physically literal speed of sound
// (marble speeds top out well under this).
const DOPPLER_SPEED_OF_SOUND = 40;
const DOPPLER_MAX_SHIFT = 0.3;

/**
 * Doppler playback-rate multiplier for a marble's audio, based on its velocity
 * relative to the camera. Returns 1 (no shift) when camera state isn't available yet.
 * @param {Pick<FrameState, '_cameraState'>} game
 * @param {RAPIER.RigidBody} rb
 * @returns {number}
 */
export function computeMarbleDopplerRate(game, rb) {
    const eye = game._cameraState?.eye;
    if (!eye) return 1;
    const v = rb.linvel();
    const p = rb.translation();
    return getMarblePhysics().computeDopplerRate(
        v.x, v.y, v.z,
        eye[0], eye[1], eye[2],
        p.x, p.y, p.z,
        DOPPLER_SPEED_OF_SOUND, DOPPLER_MAX_SHIFT
    );
}

/**
 * Marble spawn, reset, respawn, and collision-audio routing (Phase B subsystem).
 */
export class MarbleRegistry {
    /** @param {MarbleRegistryHost} game */
    constructor(game) {
        this.game = game;
        this.picker = mountMarblePicker(this);
    }

    /** Marble ids this player has been granted (campaign + premium). */
    getUnlockedMarbleIds() {
        return this.game.campaignProgress?.getUnlockedMarbles?.() ?? [];
    }

    /** The persisted player marble, falling back to the default if it is locked. */
    getSelectedMarbleId() {
        return getSelectedMarbleId({ catalog: marblesInfo, unlockedIds: this.getUnlockedMarbleIds() });
    }

    /**
     * Choose the player marble for the next level. Locked / premium marbles
     * the player hasn't been granted are refused here, not just in the UI.
     * @param {string} id
     */
    selectMarble(id) {
        return selectMarble(id, { catalog: marblesInfo, unlockedIds: this.getUnlockedMarbleIds() });
    }

    /**
     * Spawn the player's selected marble (index 0) plus the level's `rivals`
     * (≤ 6 marble ids from the map), in SPAWN_SLOTS around `spawnPos`.
     * @param {{ x: number, y: number, z: number }} [spawnPos]
     * @param {{ playerId?: string, rivals?: readonly string[] }} [options]
     */
    createMarbles(spawnPos, options = {}) {
        const g = this.game;
        const baseSpawn = spawnPos || { x: 0, y: 8, z: -12 };
        const level = g.currentLevel ? g.levelLoader?.getLevel?.(g.currentLevel) : undefined;
        const roster = resolveSpawnRoster({
            catalog: marblesInfo,
            playerId: options.playerId ?? this.getSelectedMarbleId(),
            rivals: options.rivals ?? level?.rivals ?? [],
        });

        roster.forEach((info, slotIndex) => {
            const radius = info.radius || 0.5;
            const scale = radius / 0.5;
            // The roster is at most 1 + MAX_RIVALS = SPAWN_SLOTS.length, and slot 0 always exists.
            const slot = /** @type {{ x: number, y: number, z: number }} */ (SPAWN_SLOTS[slotIndex] ?? SPAWN_SLOTS[0]);
            const pos = {
                x: baseSpawn.x + slot.x,
                // Larger marbles start higher so they don't spawn inside the floor.
                y: baseSpawn.y + slot.y + Math.max(0, radius - 0.5),
                z: baseSpawn.z + slot.z,
            };

            const { rigidBody, collider } = this._createMarbleBody(pos, info, radius);

            const entity = g.Filament.EntityManager.get().create();

            const isCube = info.geometry === 'cube';
            const isPlayerSpawn = g.marbles.length === 0;
            const spawnTier = isPlayerSpawn ? MATERIAL_TIER.FULL : MATERIAL_TIER.SIMPLIFIED;
            const presetName = info.materialType || 'polishedMarble';

            const { instance: matInstance, preset } = createMarbleMaterialInstance(
                g,
                presetName,
                info.color,
                spawnTier,
            );

            const startLod = isCube ? null : (isPlayerSpawn ? 0 : 1);
            const lodMeshes = isCube ? null : g.marbleLodMeshes;
            // Only read for spheres, where `startLod` is set.
            const startMesh = startLod == null ? undefined : lodMeshes?.[startLod];
            const vb = isCube ? g.vb : (startMesh?.vb ?? g.sphereVb);
            const ib = isCube ? g.ib : (startMesh?.ib ?? g.sphereIb);
            const castShadows = isCube ? true : (startMesh?.castShadows !== false);

            g.Filament.RenderableManager.Builder(1)
                .boundingBox({ center: [0, 0, 0], halfExtent: [radius, radius, radius] })
                .material(0, matInstance)
                .geometry(0, g.Filament['RenderableManager$PrimitiveType'].TRIANGLES, vb, ib)
                .receiveShadows(true)
                .castShadows(castShadows)
                .build(g.engine, entity);

            g.scene.addEntity(entity);

            /** @type {MarbleObject} */
            const marbleObj = {
                id: info.id,
                name: info.name || `Marble ${g.marbles.length + 1}`,
                isRival: slotIndex > 0,
                rigidBody,
                collider,
                entity,
                scale,
                baseScale: scale,
                baseRadius: radius,
                baseRestitution: info.restitution !== undefined ? info.restitution : 0.5,
                baseFriction: info.friction !== undefined ? info.friction : 0.5,
                baseDensity: info.density,
                color: [...info.color],
                originalColor: [...info.color],
                initialPos: pos,
                respawnPos: { ...pos },
                scoredGoals: new Set(),
                rainbow: info.rainbow,
                baseGravityScale: info.gravityScale !== undefined ? info.gravityScale : 1.0,
                originalGravityScale: info.gravityScale !== undefined ? info.gravityScale : 1.0,
                materialPreset: { ...(preset || {}), ...extractMarbleMaterialFields(info) },
                materialPresetName: presetName,
                matInstance,
                _materialTier: spawnTier,
                geometry: info.geometry || 'sphere',
                lodMeshes,
                lodLevel: startLod ?? 1,
            };

            // `undefined > 0` is false: presets without a glow stay dark.
            const presetGlow = preset?.emissiveIntensity;
            if (info.emissive) {
                marbleObj.emissive = true;
                marbleObj.lightColor = info.lightColor || info.color;
                marbleObj.lightIntensity = info.lightIntensity || 10000.0;
            } else if (presetGlow !== undefined && presetGlow > 0) {
                marbleObj.emissive = true;
                // Open preset field: an RGB triple when authored.
                const rimLightColor = /** @type {readonly number[] | undefined} */ (preset?.rimLightColor);
                marbleObj.lightColor = rimLightColor || preset?.emissive || info.color || [1, 1, 1];
                marbleObj.lightIntensity = presetGlow * 10000;
            }

            g.marbles.push(marbleObj);
            g.dynamicBodies.add(rigidBody);
            applyMarbleMaterialPreset(marbleObj, g, spawnTier);
            this._applyMarbleMaterialOverrides(marbleObj, info);
        });

        this.spawnStressMarbles(baseSpawn, getStressMarbleCount());

        g.currentMarbleIndex = 0;
        g.playerMarble = g.marbles[0] ?? null;
        if (g.selectedEl && g.playerMarble) g.selectedEl.textContent = `Selected: ${g.playerMarble.name}`;
        this.updateActiveMarbleLight();
    }

    /**
     * Dev stress harness (`?stressMarbles=N`): N ballast marbles in a grid
     * above the spawn, on the cheapest render path (simplified material tier,
     * LOD2 mesh, no shadow casting, no CCD, sleep allowed). They are real
     * `game.marbles` entries, so every per-marble system — transform sync, LOD,
     * material tiers, culling, ability targeting — sees the full count. Used
     * by the 500-marble acceptance run in `docs/RENDER_BACKENDS.md`.
     *
     * @param {{ x: number, y: number, z: number }} baseSpawn
     * @param {number} count
     * @returns {number} Marbles spawned.
     */
    spawnStressMarbles(baseSpawn, count) {
        const g = this.game;
        if (count <= 0 || !marblesInfo.length) return 0;
        const radius = 0.5;
        const spacing = 1.3;
        const side = Math.ceil(Math.sqrt(Math.min(count, 100)));
        const lodMesh = g.marbleLodMeshes?.[2] ?? g.marbleLodMeshes?.[1];
        const vb = lodMesh?.vb ?? g.sphereVb;
        const ib = lodMesh?.ib ?? g.sphereIb;
        const PrimitiveType = g.Filament['RenderableManager$PrimitiveType'];

        for (let i = 0; i < count; i++) {
            const info = /** @type {MarbleInfo} */ (marblesInfo[i % marblesInfo.length]);
            const layer = Math.floor(i / (side * side));
            const inLayer = i % (side * side);
            const pos = {
                x: baseSpawn.x + ((inLayer % side) - (side - 1) / 2) * spacing,
                y: baseSpawn.y + 3 + layer * spacing,
                z: baseSpawn.z + (Math.floor(inLayer / side) - (side - 1) / 2) * spacing,
            };
            const ballast = { ...info, radius };
            const { rigidBody, collider } = this._createMarbleBody(pos, ballast, radius, { ccd: false, canSleep: true });
            const entity = g.Filament.EntityManager.get().create();
            const presetName = info.materialType || 'polishedMarble';
            const { instance: matInstance, preset } = createMarbleMaterialInstance(
                g,
                presetName,
                info.color,
                MATERIAL_TIER.SIMPLIFIED,
            );
            g.Filament.RenderableManager.Builder(1)
                .boundingBox({ center: [0, 0, 0], halfExtent: [radius, radius, radius] })
                .material(0, matInstance)
                .geometry(0, PrimitiveType.TRIANGLES, vb, ib)
                .receiveShadows(true)
                .castShadows(false)
                .build(g.engine, entity);
            g.scene.addEntity(entity);

            /** @type {MarbleObject} */
            const marbleObj = {
                id: info.id,
                name: `Stress ${i + 1}`,
                isRival: false,
                isStress: true,
                rigidBody,
                collider,
                entity,
                scale: 1,
                baseScale: 1,
                baseRadius: radius,
                baseRestitution: info.restitution !== undefined ? info.restitution : 0.5,
                baseFriction: info.friction !== undefined ? info.friction : 0.5,
                baseDensity: info.density,
                color: [...info.color],
                originalColor: [...info.color],
                initialPos: pos,
                respawnPos: { ...pos },
                scoredGoals: new Set(),
                baseGravityScale: info.gravityScale !== undefined ? info.gravityScale : 1.0,
                originalGravityScale: info.gravityScale !== undefined ? info.gravityScale : 1.0,
                materialPreset: { ...(preset || {}) },
                materialPresetName: presetName,
                matInstance,
                _materialTier: MATERIAL_TIER.SIMPLIFIED,
                geometry: 'sphere',
                lodMeshes: g.marbleLodMeshes,
                lodLevel: lodMesh?.level ?? 1,
            };
            g.marbles.push(marbleObj);
            g.dynamicBodies.add(rigidBody);
        }
        console.info(`[STRESS] Spawned ${count} ballast marbles (?stressMarbles)`);
        return count;
    }

    /**
     * Dynamic ball body (+ collider on the main thread) for one marble.
     * @param {{ x: number, y: number, z: number }} pos
     * @param {MarbleInfo} info
     * @param {number} radius
     * @param {{ ccd?: boolean, canSleep?: boolean }} [flags] Stress ballast turns CCD off and allows sleep.
     * @returns {{ rigidBody: MarbleObject['rigidBody'], collider: NonNullable<MarbleObject['collider']> | null }}
     */
    _createMarbleBody(pos, info, radius, flags = {}) {
        const g = this.game;
        const ccd = flags.ccd ?? true;
        const canSleep = flags.canSleep ?? false;
        // CCD: boosted marbles move far enough per step to tunnel thin walls.
        const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
            .setTranslation(pos.x, pos.y, pos.z)
            .setCanSleep(canSleep)
            .setCcdEnabled(ccd);

        if (info.gravityScale !== undefined) bodyDesc.setGravityScale(info.gravityScale);
        if (info.linearDamping !== undefined) bodyDesc.setLinearDamping(info.linearDamping);
        if (info.angularDamping !== undefined) bodyDesc.setAngularDamping(info.angularDamping);

        let rigidBody;
        let collider = null;

        if (g.physicsBackend?.isWorkerMode?.()) {
            rigidBody = g.physicsBackend.registerBody({
                type: 'dynamic',
                translation: [pos.x, pos.y, pos.z],
                rotation: [0, 0, 0, 1],
                collider: {
                    type: 'ball',
                    radius,
                    density: info.density,
                    friction: info.friction !== undefined ? info.friction : undefined,
                    restitution: info.restitution !== undefined ? info.restitution : 0.5,
                },
                gravityScale: info.gravityScale,
                linearDamping: info.linearDamping,
                angularDamping: info.angularDamping,
                canSleep,
                ccd,
            });
        } else {
            rigidBody = g.world.createRigidBody(bodyDesc);

            const colliderDesc = RAPIER.ColliderDesc.ball(radius)
                .setRestitution(info.restitution !== undefined ? info.restitution : 0.5);

            if (info.density) colliderDesc.setDensity(info.density);
            if (info.friction !== undefined) colliderDesc.setFriction(info.friction);

            collider = g.world.createCollider(colliderDesc, rigidBody);
        }

        return { rigidBody, collider };
    }

    /**
     * @param {MarbleObject} marble
     * @param {MarbleInfo} info
     */
    _applyMarbleMaterialOverrides(marble, info) {
        const g = this.game;
        const mat = marble?.matInstance;
        if (!mat) return;
        if (info.roughness !== undefined) mat.setFloatParameter('roughness', info.roughness);
        if (!g.hasProceduralMaterial) return;
        if (info.metallic !== undefined) mat.setFloatParameter('metallic', info.metallic);
        if (info.reflectance !== undefined) mat.setFloatParameter('reflectance', info.reflectance);
        if (info.clearCoat !== undefined) mat.setFloatParameter('clearCoat', info.clearCoat);
        if (info.clearCoatRoughness !== undefined) mat.setFloatParameter('clearCoatRoughness', info.clearCoatRoughness);
        if (info.bumpScale !== undefined) mat.setFloatParameter('bumpScale', info.bumpScale);
        if (info.bumpFrequency !== undefined) mat.setFloatParameter('bumpFrequency', info.bumpFrequency);
        if (info.anisotropy !== undefined) mat.setFloatParameter('anisotropyStrength', info.anisotropy);
        if (info.grainScale !== undefined) mat.setFloatParameter('grainScale', info.grainScale);
        if (info.scratchesIntensity !== undefined) mat.setFloatParameter('scratchesIntensity', info.scratchesIntensity);
        // Marble data flags glowing marbles with `emissive: true` (the glow
        // colour is their lightColor / color); a preset may give an RGB instead.
        const glow = Array.isArray(info.emissive) ? info.emissive : info.emissive ? (info.lightColor || info.color) : null;
        if (Array.isArray(glow) && glow.length === 3) {
            mat.setColor3Parameter('emissive', g.Filament.RgbType.LINEAR, glow);
        }
        if (info.emissiveIntensity !== undefined) {
            mat.setFloatParameter('emissiveIntensity', info.emissiveIntensity);
        }
    }

    updateActiveMarbleLight() {
        const g = this.game;
        if (g.activeMarbleLightEntity) {
            g.lightingBudget?.unregister(g.activeMarbleLightEntity);
            g.scene.remove(g.activeMarbleLightEntity);
            g.engine.destroyEntity(g.activeMarbleLightEntity);
            g.Filament.EntityManager.get().destroy(g.activeMarbleLightEntity);
            g.activeMarbleLightEntity = null;
        }

        const marble = g.playerMarble;
        if (!marble?.emissive) return;

        const quality = g.settings?.graphics?.quality || 'medium';
        if (!shouldUseMarbleProxyLight(quality)) {
            return;
        }

        const lightEntity = g.Filament.EntityManager.get().create();
        g.Filament.LightManager.Builder(g.Filament['LightManager$Type'].POINT)
            .color(marble.lightColor || marble.color)
            .intensity(marble.lightIntensity || 10000.0)
            .falloff(20.0)
            .castShadows(false)
            .build(g.engine, lightEntity);
        g.scene.addEntity(lightEntity);
        g.activeMarbleLightEntity = lightEntity;
        marble.lightEntity = lightEntity;

        g.lightingBudget?.register({
            entity: lightEntity,
            owner: LIGHT_OWNER.player,
            getPos: () => {
                const t = marble.rigidBody?.translation?.();
                return t ? { x: t.x, y: t.y, z: t.z } : marble.initialPos;
            },
            falloff: 20,
            baseIntensity: marble.lightIntensity || 10000,
            castsShadow: false,
        });
    }

    getLeader() {
        const g = this.game;
        let maxZ = -Infinity;
        let leader = null;
        for (const m of g.marbles) {
            const t = m.rigidBody.translation();
            if (t.z > maxZ) {
                maxZ = t.z;
                leader = m;
            }
        }
        return leader;
    }

    respawnToLastCheckpoint() {
        const g = this.game;
        if (!g.playerMarble) return;
        // In a ranked run a manual respawn is a recorded input, applied by RunSim.
        if (g.rankedRun?.active) {
            g.rankedRun.requestRespawn();
            return;
        }

        const m = g.playerMarble;
        const respawn = m.respawnPos || m.initialPos;
        m.rigidBody.setTranslation(respawn, true);
        m.rigidBody.setLinvel({ x: 0, y: 0, z: 0 }, true);
        m.rigidBody.setAngvel({ x: 0, y: 0, z: 0 }, true);
        m.scoredGoals.clear();
        this.resetPlayerAbilityState();

        g._rewindHead = 0;
        g._rewindCount = 0;
        if (g.score > 0) {
            g.score = Math.max(0, g.score - 50);
            if (g.scoreEl) g.scoreEl.textContent = 'Score: ' + g.score;
            if (typeof g.showTrickMessage === 'function') {
                g.showTrickMessage('-50 Respawn Penalty', '#ff0000');
            }
        }

        g.combo = 1;
        if (g.comboEl) {
            g.comboEl.style.display = 'none';
            g.comboEl.textContent = 'Combo: x1';
        }
        if (g.combobarContainerEl) {
            g.combobarContainerEl.style.display = 'none';
        }

        if (typeof g.triggerCheckpointFlash === 'function') {
            g.triggerCheckpointFlash();
        }

        if (typeof audio !== 'undefined' && audio.playJump) {
            audio.playJump();
        }
    }

    /**
     * Clear per-life movement/ability state: double-jump, hover, charging jump /
     * stomp / dash / air-dash (restoring gravity they suspended), and any
     * active grapple. Called on respawn, reset and level clear.
     */
    resetPlayerAbilityState() {
        const g = this.game;
        const rb = g.playerMarble?.rigidBody;
        if (rb && (g.isChargingStomp || g.isChargingAirDash)) {
            const base = g.playerMarble?.baseGravityScale ?? 1.0;
            rb.setGravityScale(g.flipActive ? -base : base, true);
        }

        if (g.hoverActive || g.hoverSavedGravity != null) releaseHover(g);
        if (g.maxHoverEnergy) g.hoverEnergy = g.maxHoverEnergy;

        g.hasDoubleJumped = false;
        g.jumpCount = 0;
        g.isChargingJump = false;
        g.jumpCharge = 0;
        g.isChargingStomp = false;
        g.isStomping = false;
        g.isChargingDash = false;
        g.dashCharge = 0;
        g.isChargingAirDash = false;
        if (g.isGrappling || g.grappleTargetBody) g.cancelGrapple?.();
    }

    resetMarbles() {
        const g = this.game;
        audio.stopAllRolling();

        for (const m of g.marbles) {
            m.rigidBody.setTranslation(m.initialPos, true);
            m.rigidBody.setLinvel({ x: 0, y: 0, z: 0 }, true);
            m.rigidBody.setAngvel({ x: 0, y: 0, z: 0 }, true);
            m.scoredGoals.clear();
            m.respawnPos = { ...m.initialPos };

            m.sizeState = 0;
            if (m.scale !== m.baseScale) {
                if (m.collider) {
                    g.world.removeCollider(m.collider, true);
                }
                const desc = RAPIER.ColliderDesc.ball(m.baseRadius)
                    .setRestitution(m.baseRestitution !== undefined ? m.baseRestitution : 0.5)
                    .setFriction(m.baseFriction !== undefined ? m.baseFriction : 0.5);
                if (m.baseDensity) {
                    desc.setDensity(m.baseDensity);
                }
                m.collider = g.world.createCollider(desc, m.rigidBody);
                m.scale = m.baseScale;
            }
        }

        for (const cp of g.checkpoints) {
            cp.activated = false;
            if (cp.matInstance) {
                cp.matInstance.setColor3Parameter('baseColor', g.Filament.RgbType.sRGB, [0.0, 1.0, 1.0]);
            }
        }

        g.score = 0;
        if (g.scoreEl) g.scoreEl.textContent = 'Score: 0';
        g.combo = 1;
        g.comboTimer = 0;
        if (g.comboEl) {
            g.comboEl.style.display = 'none';
            g.comboEl.textContent = 'Combo: x1';
        }
        if (g.combobarContainerEl) g.combobarContainerEl.style.display = 'none';
        if (g.combobarEl) g.combobarEl.style.width = '0%';

        this.resetPlayerAbilityState();
        g.currentMarbleIndex = 0;
        g.playerMarble = g.marbles[0] ?? null;
        if (g.selectedEl) g.selectedEl.textContent = `Selected: ${g.playerMarble ? g.playerMarble.name : 'None'}`;

        g.adrenaline = 0;
        g.currentFov = g.baseFov;
        if (g.nearMisses) g.nearMisses.clear();

        g.chameleonState = 0;
        if (g.playerMarble) {
            g.playerMarble.baseGravityScale = g.playerMarble.originalGravityScale || g.playerMarble.baseGravityScale || 1.0;
            g.playerMarble.rigidBody.setGravityScale(g.playerMarble.baseGravityScale, true);
            const rcm = g.engine.getRenderableManager();
            const inst = rcm.getInstance(g.playerMarble.entity);
            if (g.playerMarble.originalColor) {
                g.playerMarble.color = [...g.playerMarble.originalColor];
                rcm.getMaterialInstanceAt(inst, 0).setColor3Parameter('baseColor', g.Filament.RgbType.sRGB, g.playerMarble.originalColor);
            }
        }

        g.flipActive = false;
        g.jetpackActive = false;
        g.aimYaw = 0;
        g.chargePower = 0;
        g.charging = false;
        if (g.powerbarEl) g.powerbarEl.style.width = '0%';
        g.levelComplete = false;
        g._rewindHead = 0;
        g._rewindCount = 0;
        g.ghostReplay?.beginRecording();
        g.ghostReplay?.resetPlayback();
        g.levelStartTime = Date.now();

        if (g.portalA) g.destroyPortal(g.portalA);
        if (g.portalB) g.destroyPortal(g.portalB);
        g.portalA = null;
        g.portalB = null;
        const portalAStatus = document.getElementById('portal-a-status');
        const portalBStatus = document.getElementById('portal-b-status');
        if (portalAStatus) portalAStatus.style.color = '#444';
        if (portalBStatus) portalBStatus.style.color = '#444';

        /**
         * @param {import('../../types/world-objects.ts').ActiveProjectile[]} list
         * @returns {import('../../types/world-objects.ts').ActiveProjectile[]}
         */
        const drainProjectiles = (list) => {
            if (!list?.length) return [];
            for (const obj of [...list]) {
                if (obj.rigidBody) {
                    g.dynamicBodies.delete(obj.rigidBody);
                    g.world.removeRigidBody(obj.rigidBody);
                }
                g.effectPool?.releaseProjectile(obj);
            }
            return [];
        };

        g.activeMissiles = drainProjectiles(g.activeMissiles);
        g.activeBombs = drainProjectiles(g.activeBombs);
        g.activeBlackHoles = drainProjectiles(g.activeBlackHoles);

        g.dynamicBodies = new Set();
        for (const m of g.marbles) g.dynamicBodies.add(m.rigidBody);
        for (const obj of g.dynamicObjects) g.dynamicBodies.add(obj.rigidBody);
    }

    processCollisionEvents() {
        const g = this.game;
        if (!g.world) return;

        const processedCollisions = new Set();
        const touchingSurfaces = new Map();

        for (let i = 0; i < g.marbles.length; i++) {
            const marble = /** @type {MarbleObject} */ (g.marbles[i]);
            const rb = marble.rigidBody;
            const velocity = rb.linvel();
            const speed = Math.hypot(velocity.x, velocity.y, velocity.z);
            const angVel = rb.angvel();
            const angularSpeed = Math.hypot(angVel.x, angVel.y, angVel.z);

            const radius = marble.scale * 0.5 || 0.5;
            const pos = rb.translation();

            const rayDir = { x: 0, y: g.flipActive ? 1 : -1, z: 0 };
            const hit = g.physicsQueries.castRay(pos, rayDir, radius + 0.1, {
                excludeBody: rb,
                excludeSensors: true,
            });
            if (hit) {
                const otherHandle = hit.bodyHandle;

                if (otherHandle != null) {
                    if (hit.bodyType === 'fixed') {
                        const material = audio.getMaterial(otherHandle);
                        const dopplerRate = computeMarbleDopplerRate(g, rb);

                        touchingSurfaces.set(i, { material, speed, angularSpeed, radius, dopplerRate });

                        const collisionId = `${rb.handle}-${otherHandle}`;
                        if (!processedCollisions.has(collisionId) && speed > 2.5) {
                            processedCollisions.add(collisionId);
                            const marbleMat = marble.materialPresetName || 'glass';
                            audio.playCollision({
                                velocity: speed,
                                radius,
                                marbleMaterial: marbleMat,
                                surfaceMaterial: material,
                                id: `surface-${rb.handle}`,
                                position: { x: pos.x, y: pos.y, z: pos.z },
                                dopplerRate,
                            });
                        }
                    }
                }
            }
        }

        for (let i = 0; i < g.marbles.length; i++) {
            const marbleId = `marble-${i}`;
            const surfaceInfo = touchingSurfaces.get(i);

            if (surfaceInfo && surfaceInfo.speed > 0.3) {
                const rollingId = `${marbleId}-rolling`;
                if (!audio.rollingSounds || !audio.rollingSounds.has(rollingId)) {
                    audio.startRolling(rollingId, surfaceInfo.radius, surfaceInfo.material);
                }
                audio.updateRolling(rollingId, surfaceInfo.speed, surfaceInfo.angularSpeed, surfaceInfo.dopplerRate);
            } else {
                audio.stopRolling(`${marbleId}-rolling`);
            }
        }
    }
}

export { extractMarbleMaterialFields } from './marble-material-fields.js';
