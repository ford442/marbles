// All ray queries go through the typed facade, which owns Rapier's castRay
// argument order and normalises timeOfImpact → toi.
const CAST_RAY_RULE = {
    selector: 'CallExpression[callee.property.name=/^(castRay|castRayAndGetNormal|intersectionsWithRay)$/]'
        + ':not([callee.object.property.name="physicsQueries"])'
        + ':not([callee.object.name=/^(physicsQueries|queries)$/])',
    message: 'Cast rays through game.physicsQueries (src/game/systems/physics-queries.ts), '
        + 'not Rapier directly.',
};

// quatFromEuler's positional (yaw, pitch, roll) actually rotate about Z, Y, X,
// which banked "ramps" sideways in several zones. Zone code uses named axes.
const EULER_RULE = {
    selector: 'Identifier[name=/^quatFromEuler/]',
    message: 'quatFromEuler is ambiguous (its "yaw" rotates about Z). Use '
        + 'quatFromYawPitchRoll({ yaw, pitch, roll }) from src/math.ts.',
};

// src/sim/ (docs/architecture/sim.md) is the deterministic simulation every
// runtime shares: it imports only itself (Rapier as types; the caller passes
// the runtime in), and reads no wall clock, no Math.random and no
// engine-dependent Math (V8 and SpiderMonkey round sin/cos/exp/… differently;
// det-trig.ts has exact yaw trig). tsconfig.sim.json adds the no-DOM check.
const SIM_BANNED_MATH = [
    'random', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2', 'sinh', 'cosh', 'tanh',
    'asinh', 'acosh', 'atanh', 'exp', 'expm1', 'log', 'log1p', 'log2', 'log10', 'pow', 'cbrt', 'hypot',
];
const SIM_RULES = {
    '@typescript-eslint/no-restricted-imports': ['error', {
        paths: [
            {
                name: '@dimforge/rapier3d-compat',
                allowTypeImports: true,
                message: 'The sim gets Rapier from its caller (SimOptions.rapier); import its types only.',
            },
            { name: '@dimforge/rapier3d', message: 'The sim gets Rapier from its caller; import types from -compat.' },
        ],
        patterns: [{
            group: ['../*', '*/filament*', 'filament*'],
            message: 'src/sim/ imports only src/sim/ (no game, DOM, Filament or audio code).',
        }],
    }],
    'no-restricted-globals': ['error',
        ...['window', 'document', 'navigator', 'location', 'localStorage', 'performance', 'Filament',
            'requestAnimationFrame', 'setTimeout', 'setInterval', 'fetch', 'process', 'console']
            .map((name) => ({ name, message: `src/sim/ must not use ${name} (sim time and sim.rng only).` })),
    ],
    'no-restricted-properties': ['error',
        { object: 'Date', property: 'now', message: 'Use sim time (sim.steps × dt), not the wall clock.' },
        ...SIM_BANNED_MATH.map((property) => ({
            object: 'Math',
            property,
            message: property === 'random'
                ? 'Use sim.rng (seeded), not Math.random.'
                : `Math.${property} is not bit-exact across JS engines; use det-trig.ts or exact arithmetic.`,
        })),
    ],
    'no-restricted-syntax': ['error', CAST_RAY_RULE, {
        selector: 'NewExpression[callee.name="Date"]',
        message: 'Use sim time (sim.steps × dt), not the wall clock.',
    }],
};

module.exports = {
    root: true,
    env: {
        browser: true,
        es2021: true,
        node: true,
    },
    extends: [
        'eslint:recommended',
        'plugin:@typescript-eslint/recommended',
    ],
    parser: '@typescript-eslint/parser',
    parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
    },
    plugins: [
        '@typescript-eslint',
    ],
    globals: {
        Filament: 'readonly',
        GPUBufferUsage: 'readonly',
        GPUMapMode: 'readonly',
        GPUTextureUsage: 'readonly',
        GPUShaderStage: 'readonly',
    },
    rules: {
        'no-empty': ['error', { allowEmptyCatch: true }],
        'no-unused-vars': 'off',
        '@typescript-eslint/no-unused-vars': 'warn',
        'no-console': 'off',
        'prefer-const': 'error',
        'no-var': 'error',
        'no-loop-func': 'warn',
        'no-sequences': 'warn',
        'max-len': ['warn', { code: 100 }],
        complexity: ['warn', 10],
        'max-params': ['warn', 4],
        'no-bitwise': 'off',
        'no-loss-of-precision': 'warn',
        '@typescript-eslint/no-require-imports': 'off',
        '@typescript-eslint/no-explicit-any': 'off',
        '@typescript-eslint/ban-ts-comment': 'off',
        'no-restricted-syntax': ['error', CAST_RAY_RULE],
    },
    overrides: [
        {
            // The facade and the backends implement the queries.
            files: [
                'src/game/systems/physics-queries.ts',
                'src/game/systems/physics-backend.ts',
            ],
            rules: { 'no-restricted-syntax': 'off' },
        },
        {
            files: ['src/zones/**/*.js', 'src/zones/**/*.ts'],
            rules: { 'no-restricted-syntax': ['error', CAST_RAY_RULE, EULER_RULE] },
        },
        {
            files: ['src/sim/**/*.ts'],
            rules: SIM_RULES,
        },
        {
            // `declare global { var … }` is the only way to type globals.
            files: ['**/*.d.ts'],
            rules: { 'no-var': 'off' },
        },
        {
            files: ['tests/**/*.js', 'scripts/**/*.js', 'scripts/**/*.cjs'],
            rules: {
                '@typescript-eslint/no-unused-vars': 'off',
                'max-len': 'off',
                complexity: 'off',
            },
        },
    ],
    ignorePatterns: [
        'node_modules/',
        'dist/',
        'build/',
        'wasm/build/',
        'docs/backups/',
        'emsdk/',
        '*.wasm',
    ],
};
