/**
 * Translate gizmo for the map editor: pure hit-testing and drag math (the
 * MapEditor draws the handles and turns a finished drag into one
 * `cmdMoveZones`, so a drag is a single undo step).
 *
 * Handles sit on a horizontal plane `GIZMO_LIFT` above the selection's anchor:
 * an X arm (red), a Z arm (blue) and a centre square (XZ). Alt-dragging the
 * centre moves along Y by screen-space distance.
 */
import { snapScalar } from './snap.ts';
import type { MapVec3 } from '../types/map.ts';
import type { Vec3Delta } from './map-commands.ts';

export type GizmoHandle = 'x' | 'z' | 'xz' | 'y';

/** Arm length at zoom scale 1 (m). */
export const GIZMO_ARM = 3;
/** Handles float this far above the anchor so solid zones don't hide them. */
export const GIZMO_LIFT = 1;
/** World metres per screen pixel for a Y drag. */
export const GIZMO_Y_PER_PIXEL = 0.05;

/** Gizmo size for an editor camera zoom (keeps the handles a similar on-screen size). */
export function gizmoScale(zoom: number): number {
    return Math.min(Math.max(zoom / 30, 0.5), 4);
}

/**
 * Which handle (if any) a point on the gizmo plane hits.
 * @param anchor  selection anchor (the gizmo origin, before the lift)
 * @param p       pointer projected onto the plane y = anchor.y + GIZMO_LIFT
 */
export function pickGizmoHandle(anchor: MapVec3, p: { x: number; z: number }, scale = 1, alt = false): GizmoHandle | null {
    const dx = p.x - anchor.x;
    const dz = p.z - anchor.z;
    const arm = GIZMO_ARM * scale;
    const halfWidth = 0.6 * scale;
    if (Math.abs(dx) <= 0.9 * scale && Math.abs(dz) <= 0.9 * scale) return alt ? 'y' : 'xz';
    if (dx > 0 && dx <= arm + 0.4 * scale && Math.abs(dz) <= halfWidth) return 'x';
    if (dz > 0 && dz <= arm + 0.4 * scale && Math.abs(dx) <= halfWidth) return 'z';
    return null;
}

/**
 * The move a drag describes so far, constrained to the handle and snapped to
 * the grid.
 */
export function gizmoDelta(
    handle: GizmoHandle,
    start: { x: number; z: number; screenY: number },
    now: { x: number; z: number; screenY: number },
    snap: { enabled: boolean; gridSize: number },
): Vec3Delta {
    let d: { x: number; y: number; z: number };
    if (handle === 'y') {
        d = { x: 0, y: (start.screenY - now.screenY) * GIZMO_Y_PER_PIXEL, z: 0 };
    } else {
        d = { x: now.x - start.x, y: 0, z: now.z - start.z };
        if (handle === 'x') d.z = 0;
        if (handle === 'z') d.x = 0;
    }
    return {
        x: snapScalar(d.x, snap.gridSize, snap.enabled),
        y: snapScalar(d.y, snap.gridSize, snap.enabled),
        z: snapScalar(d.z, snap.gridSize, snap.enabled),
    };
}

export function isZeroDelta(d: Vec3Delta): boolean {
    return !d.x && !d.y && !d.z;
}
