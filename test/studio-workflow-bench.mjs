// Opt in with node test/studio-workflow-bench.mjs [--quick].
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { build, check, describe, practice, trace } from '../web/studio.mjs';
import { cart, change, draft, engine, spec, view } from './studio-workflow-fixture.mjs';

const rounds = process.argv.includes('--quick') ? 3 : 25;
function measure(name, run, validate) {
  const samples = [];
  for (let round = -2; round < rounds; round++) {
    const start = performance.now();
    const output = run();
    const elapsed = performance.now() - start;
    validate(output);
    if (round >= 0) samples.push(elapsed);
  }
  samples.sort((a, b) => a - b);
  const at = p => samples[Math.ceil(rounds * p) - 1].toFixed(3);
  return { name, rounds, medianMs: at(0.5), p95Ms: at(0.95) };
}

const first = draft();
const stroke = { paint: 1, cells: Array.from({ length: 8 }, (_, i) => i + 16) };
const config = spec({ marks: 'hold', refill: false, points: 2 });
const bytes = cart(config);
const pairs = [[4, 3], ...Array(63).fill([0, 0])];
let full = first;
for (let version = 2; version <= 65; version++) full = change(full, { version });
const scores = result => result.pawns.map(p => p.gems);
console.table([
  measure('validate board', () => check(engine, config), issues => assert.deepEqual(issues, [])),
  measure('compile game', () => build(engine, config), result => assert.deepEqual(result, bytes)),
  measure('describe scoring', () => describe(engine, bytes), result => assert.equal(result.spec.points, 2)),
  measure('paint wall row', () => change(first, stroke), result => {
    assert.deepEqual(view(result).spec.tiles.slice(16, 24), Array(8).fill(1));
  }),
  measure('inspect full undo history', () => view(full), result => {
    assert.deepEqual([result.undo, result.spec.version], [64, 65]);
  }),
  measure('practice 64 ticks', () => practice(engine, bytes, pairs), result => {
    assert.equal(result.finished, true);
    assert.deepEqual(scores(result), [128, 128]);
  }),
  measure('scrub 64 ticks', () => trace(engine, bytes, pairs), frames => {
    assert.equal(frames.length, 65);
    assert.deepEqual(scores(frames[32]), [64, 64]);
  }),
]);
