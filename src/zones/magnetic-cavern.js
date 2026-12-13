// @ts-check
import RAPIER from '@dimforge/rapier3d-compat';
import { audio } from '../audio/audio-engine.ts';

/** @typedef {import('../types/zone-host.ts').ZoneBuildHost} ZoneBuildHost */
/** @typedef {import('../types/geometry.ts').Vec3} Vec3 */
/** @typedef {readonly number[]} RGB */

/**
 * @param {ZoneBuildHost} game
 * @param {Vec3} offset
 */
export function createMagneticCavernZone(game, offset) {
    const F = game.Filament;
    const floorQ = { x: 0, y: 0, z: 0, w: 1 };

    // Helper to create a basic filament visual entity inline
    /**
     * @param {Vec3} pos
     * @param {Vec3} halfExtents
     * @param {RGB} color
     * @param {number} [roughness]
     * @param {boolean} [bump]
     */
    const createVisual = (pos, halfExtents, color, roughness = 0.4, bump = false) => {
        const entity = F.EntityManager.get().create();
        const matInstance = game.material.createInstance();
        matInstance.setColor3Parameter('baseColor', F.RgbType.sRGB, color);
        matInstance.setFloatParameter('roughness', roughness);

        if (bump && game.hasProceduralMaterial) {
            matInstance.setFloatParameter('bumpScale', 0.05);
            matInstance.setFloatParameter('bumpFrequency', 30.0);
        }

        F.RenderableManager.Builder(1)
            .boundingBox({ center: [0, 0, 0], halfExtent: [halfExtents.x, halfExtents.y, halfExtents.z] })
            .material(0, matInstance)
            .geometry(0, F.RenderableManager$PrimitiveType.TRIANGLES, game.vb, game.ib)
            .receiveShadows(true)
            .castShadows(true)
            .build(game.engine, entity);

        game.scene.addEntity(entity);
        return { entity, matInstance };
    };

    // --- Entrance Platform ---
    {
        const hExtents = { x: 5, y: 0.5, z: 5 };
        const bodyDesc = RAPIER.RigidBodyDesc.fixed()
            .setTranslation(offset.x, offset.y, offset.z)
            .setRotation(floorQ);
        const body = game.world.createRigidBody(bodyDesc);
        const colliderDesc = RAPIER.ColliderDesc.cuboid(hExtents.x, hExtents.y, hExtents.z);
        game.world.createCollider(colliderDesc, body);
        game.staticBodies.push(body);
        audio.registerBodyMaterial(body, 'concrete');

        const { entity } = createVisual({ x: offset.x, y: offset.y, z: offset.z }, hExtents, [0.2, 0.2, 0.25]);

        const mat = new Float32Array([
            hExtents.x * 2, 0, 0, 0,
            0, hExtents.y * 2, 0, 0,
            0, 0, hExtents.z * 2, 0,
            offset.x, offset.y, offset.z, 1
        ]);
        const tcm = game.engine.getTransformManager();
        const inst = tcm.getInstance(entity);
        tcm.setTransform(inst, mat);
    }

    // --- Icy Track Segment ---
    {
        const hExtents = { x: 4, y: 0.5, z: 15 };
        const pos = { x: offset.x, y: offset.y - 2, z: offset.z + 20 };
        const bodyDesc = RAPIER.RigidBodyDesc.fixed()
            .setTranslation(pos.x, pos.y, pos.z)
            .setRotation(floorQ);
        const body = game.world.createRigidBody(bodyDesc);

        // Low friction for ice
        const colliderDesc = RAPIER.ColliderDesc.cuboid(hExtents.x, hExtents.y, hExtents.z).setFriction(0.01);
        game.world.createCollider(colliderDesc, body);
        game.staticBodies.push(body);
        audio.registerBodyMaterial(body, 'glass'); // Glass/Ice sound

        const { entity } = createVisual(pos, hExtents, [0.6, 0.8, 1.0], 0.0); // Very low roughness for ice

        const mat = new Float32Array([
            hExtents.x * 2, 0, 0, 0,
            0, hExtents.y * 2, 0, 0,
            0, 0, hExtents.z * 2, 0,
            pos.x, pos.y, pos.z, 1
        ]);
        const tcm = game.engine.getTransformManager();
        const inst = tcm.getInstance(entity);
        tcm.setTransform(inst, mat);
    }

    // --- Hovering Magnetic Obstacles (Kinematic) ---
    for (let i = 0; i < 3; i++) {
        const hExtents = { x: 2, y: 0.5, z: 2 };
        const pos = { x: offset.x, y: offset.y - 2, z: offset.z + 45 + i * 10 };

        const bodyDesc = RAPIER.RigidBodyDesc.kinematicPositionBased()
            .setTranslation(pos.x, pos.y, pos.z);
        const body = game.world.createRigidBody(bodyDesc);

        const colliderDesc = RAPIER.ColliderDesc.cuboid(hExtents.x, hExtents.y, hExtents.z).setFriction(1.0);
        game.world.createCollider(colliderDesc, body);
        audio.registerBodyMaterial(body, 'metal');

        const { entity } = createVisual(pos, hExtents, [0.8, 0.1, 0.9], 0.3, true);

        // Add to moving platforms array for update in render loop
        game.movingPlatforms.push({
            rigidBody: body,
            entity: entity,
            halfExtents: hExtents,
            type: 'horizontal',
            center: offset.x,
            amplitude: 6.0,
            initialPos: { ...pos },
            speed: 1.5 + Math.random()
        });

        // Add a point light to make the magnetic platform glow
        const lightEntity = F.EntityManager.get().create();
        F.LightManager.Builder(F['LightManager$Type'].POINT)
            .color([0.8, 0.1, 0.9])
            .intensity(50000.0)
            .falloff(10.0)
            .position([pos.x, pos.y + 1, pos.z])
            .build(game.engine, lightEntity);
        game.scene.addEntity(lightEntity);

        // We push this to staticEntities just so it doesn't get GC'd. (Technically it moves, but light moves aren't strictly handled here without a script, so it's a static light above its center).
        game.staticEntities.push(lightEntity);
    }

    // --- Exit Platform ---
    {
        const hExtents = { x: 5, y: 0.5, z: 5 };
        const pos = { x: offset.x, y: offset.y - 2, z: offset.z + 80 };
        const bodyDesc = RAPIER.RigidBodyDesc.fixed()
            .setTranslation(pos.x, pos.y, pos.z)
            .setRotation(floorQ);
        const body = game.world.createRigidBody(bodyDesc);
        const colliderDesc = RAPIER.ColliderDesc.cuboid(hExtents.x, hExtents.y, hExtents.z);
        game.world.createCollider(colliderDesc, body);
        game.staticBodies.push(body);
        audio.registerBodyMaterial(body, 'metal');

        const { entity } = createVisual(pos, hExtents, [0.8, 0.8, 0.9]);

        const mat = new Float32Array([
            hExtents.x * 2, 0, 0, 0,
            0, hExtents.y * 2, 0, 0,
            0, 0, hExtents.z * 2, 0,
            pos.x, pos.y, pos.z, 1
        ]);
        const tcm = game.engine.getTransformManager();
        const inst = tcm.getInstance(entity);
        tcm.setTransform(inst, mat);
    }
}
