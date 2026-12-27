// Opt in with node test/physics-codec-bench.mjs. No timing thresholds in CI.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { Engine } from '../web/world.mjs';
import {
  decodePhysicsWorld, encodePhysicsWorld, physicsQueryAabb, physicsStep,
} from '../web/pong.mjs';

const engine = new Engine(new WebAssembly.Module(readFileSync(new URL('../world.wasm', import.meta.url))));
const bodies = Array.from({ length: 64 }, (_, i) => ({
  entity: i + 1, kind: 'dynamic', shape: 'circle', r: 3,
  x: 16 + (i % 8) * 32, y: 16 + Math.floor(i / 8) * 32, vx: 1, vy: 0.5,
}));
const input = { cellSize: 32, cols: 8, rows: 8, bodies: bodies.slice().reverse() };
const world = encodePhysicsWorld(input);
const encode = () => encodePhysicsWorld(input);
const decode = () => decodePhysicsWorld(world);
const query = () => physicsQueryAabb(engine, world, 0, 0, 64, 64);
const step = () => physicsStep(engine, world, 1, 4);

assert.deepEqual(encode(), encodePhysicsWorld({ ...input, bodies }));
assert.deepEqual(decode().bodies.map(({ entity }) => entity), bodies.map(({ entity }) => entity));
assert.deepEqual(query(), [1, 2, 9, 10]);
assert.deepEqual(step(), {
  contacts: [], triggers: [],
  world: encodePhysicsWorld({ ...input, bodies: bodies.map((b) => ({ ...b, x: b.x + 1, y: b.y + 0.5 })) }),
});

const cases = [
  ['encode unordered bodies', 12, () => encode().length],
  ['decode world', 64, () => decode().bodies.length],
  ['Wasm AABB query', 4, () => query().length],
  ['Wasm four-substep simulation', 4, () => step().world.length],
];
const timings = cases.map(() => []);
let total = 0;
for (let round = -4; round < 31; round++) {
  for (const [index, [, batch, operation]] of cases.entries()) {
    const start = performance.now();
    for (let i = 0; i < batch; i++) total += operation();
    const elapsed = performance.now() - start;
    if (round >= 0) timings[index].push(elapsed * 1000 / batch);
  }
}
console.table(cases.map(([name, batch], index) => {
  const sorted = timings[index].sort((a, b) => a - b);
  return { name, batch, medianUs: sorted[15], p95Us: sorted[29], iqrUs: sorted[23] - sorted[7] };
}));
assert.ok(total > 0);
