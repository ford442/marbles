// @ts-check
// The browser package is initialized by its WASM module's top-level await.
// Node continues to import rapier3d-compat directly.
import RAPIER from '@dimforge/rapier3d';
export * from '@dimforge/rapier3d';

export default { ...RAPIER, init: async () => {} };
