/**
 * The few Node built-ins scripts/level-lab.mjs uses, typed by hand: the repo
 * type-checks browser code and has no @types/node. Ambient *module*
 * declarations only (no globals), so nothing leaks into src/. Pulled in by
 * the `/// <reference path>` in level-lab.mjs.
 */
declare module 'node:fs' {
    export function readFileSync(path: string, encoding: 'utf8'): string;
    export function readFileSync(path: string): Uint8Array;
    export function writeFileSync(path: string, data: string): void;
    export function existsSync(path: string): boolean;
    const fs: { readFileSync: typeof readFileSync; writeFileSync: typeof writeFileSync; existsSync: typeof existsSync };
    export default fs;
}

declare module 'node:path' {
    export function relative(from: string, to: string): string;
    const path: { relative: typeof relative };
    export default path;
}

declare module 'node:process' {
    const process: {
        argv: string[];
        cwd(): string;
        exit(code?: number): never;
    };
    export default process;
}
