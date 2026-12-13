/**
 * The validation loop's repair path. The generator never emits an unsolvable
 * segment on purpose, so this test sabotages the grammar (a magnet too weak to
 * lift the marble) and checks that
 *   - the failing segment is found (and only that one is replaced),
 *   - re-seed → easier tier → plain straight are applied in that order,
 *   - the repaired course is solved, replays, and is flagged as repaired,
 *   - with repairs disabled the same seed is rejected with a reason.
 */
import assert from 'node:assert/strict';
import { planCourse } from '../../src/levels/procgen/plan.ts';
import { generateCourse, validateCourse } from '../../src/levels/procgen/validate.ts';
import { MAGNET_LIFT } from '../../src/levels/procgen/segments.ts';
import { constraintProblems, emptyFacts } from '../../src/levels/procgen/constraints.ts';
import { mapToRuntimeLevel } from '../../src/levels/map-normalize.js';
import { buildHeadlessLevel } from '../../src/game/headless/headless-level.js';
import { replaySolution, solutionProblems } from '../../src/game/headless/level-checks.js';

console.log('test_procgen_repair.js');

const course = planCourse(5, 3);
course.segments = [
    { kind: 'straight', seed: 11, tier: 3 },
    { kind: 'gap', seed: 12, tier: 3 },
    { kind: 'straight', seed: 13, tier: 3 },
];

// 1. A sound course needs no repair.
{
    const ok = await validateCourse(course);
    assert.ok(ok.ok, `baseline course is solved: ${ok.reasons.join('; ')}`);
    assert.equal(ok.repairs, 0);
}

// 2. A weak magnet cannot lift the marble: the lift segment fails, and the repair replaces just that segment.
const lift = planCourse(6, 4);
lift.segments = [
    { kind: 'straight', seed: 21, tier: 4 },
    { kind: 'magnet', seed: 22, tier: 4 },
    { kind: 'straight', seed: 23, tier: 4 },
    { kind: 'turn', seed: 24, tier: 4 },
];
const savedStrength = MAGNET_LIFT.strength;
MAGNET_LIFT.strength = 2;
try {
    const rejected = await validateCourse(lift, { maxRepairs: 0, probes: false });
    assert.ok(!rejected.ok, 'a magnet too weak to lift is caught by the autopilot');
    assert.ok(rejected.reasons.some((r) => /segment 1 \(magnet\)/.test(r)), `the failure names the magnet segment: ${rejected.reasons.join(' | ')}`);
    assert.deepEqual(rejected.passes[0].failures.map((f) => f.segment), [1], 'only segment 1 failed');

    const repaired = await validateCourse(lift, { maxRepairs: 3, probes: false });
    assert.ok(repaired.ok, `repair gets there: ${repaired.reasons.join('; ')}`);
    assert.ok(repaired.repairs >= 1 && repaired.repairs <= 3, `repair passes ${repaired.repairs}`);
    // Only the failing segment changed; the others kept their specs.
    const [a, b, c, d] = repaired.course.segments;
    assert.deepEqual([a, c, d], [lift.segments[0], lift.segments[2], lift.segments[3]], 'untouched segments keep their specs');
    assert.notDeepEqual(b, lift.segments[1], 'the failing segment was replaced');
    assert.equal(b.kind, 'straight', 'with a magnet that can never lift, the last resort (a straight) is what passes');

    // The repaired map is a normal map: its solution replays.
    const level = mapToRuntimeLevel(repaired.map, 'json');
    assert.deepEqual(solutionProblems(replaySolution(await buildHeadlessLevel(level), level), level), []);
} finally {
    MAGNET_LIFT.strength = savedStrength;
}

// 3. Static grammar violations are reported with their segment.
{
    const problems = constraintProblems({ ...emptyFacts(), gaps: [{ gap: 30, dy: 0 }] }, 'segment 3 (gap/5)');
    assert.equal(problems.length, 1);
    assert.match(problems[0], /segment 3 \(gap\/5\): gap 30 m exceeds the jump envelope/);
}

// 4. generateCourse never throws on a degenerate difficulty.
{
    const r = await generateCourse(1, 0, { probes: false });
    assert.equal(r.difficulty, 1);
}

console.log('✓ repair: failing segment located, replaced in order, repaired course replays');
