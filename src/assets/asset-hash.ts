// Logical → content-hashed asset paths.
//
// Production builds emit every file under assets/ as `name.<hash8>.ext` so the
// service worker can cache them as immutable (scripts/pwa/vite-plugin-marbles-pwa.mjs
// compiles the table into __ASSET_HASHES__). Dev and Node (tests, level-lab)
// have no table and use the plain names.

declare const __ASSET_HASHES__: Record<string, string> | undefined;

const TABLE: Record<string, string> = typeof __ASSET_HASHES__ === 'undefined' ? {} : __ASSET_HASHES__;

/** @param clean path relative to assets/, e.g. `maps/tutorial.json` */
export function hashedAssetPath(clean: string, table: Record<string, string> = TABLE): string {
    const hash = table[clean];
    if (!hash) return clean;
    const dot = clean.lastIndexOf('.');
    return dot <= clean.lastIndexOf('/') ? clean : `${clean.slice(0, dot)}.${hash}${clean.slice(dot)}`;
}
