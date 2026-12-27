import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Engine } from '../web/world.mjs';
import {
  decodePhysicsWorld, encodePhysicsWorld, findPath, lineOfSight, physicsQueryAabb, physicsStep,
} from '../web/pong.mjs';

const engine = new Engine(new WebAssembly.Module(readFileSync(new URL('../world.wasm', import.meta.url))));
const box = (entity, fields = {}) => ({
  entity, kind: 'dynamic', shape: 'box', x: 32, y: 32, hx: 4, hy: 4, ...fields,
});
const encode = (bodies, options = {}) => encodePhysicsWorld({ bodies, ...options });
const decoded = (step) => decodePhysicsWorld(step.world);
const start = { x: 0, y: 0 };

test('an empty grid steps without spurious records or format changes', () => {
  const world = encode([]);
  assert.deepEqual(physicsStep(engine, world), { world, contacts: [], triggers: [] });
});

test('scaled gravity updates dynamic velocity before fractional displacement', () => {
  const world = encode([box(1, { gravityScale: 0.5, vx: 2, vy: -1 })], { gravity: { x: -4, y: 8 } });
  const [after] = decoded(physicsStep(engine, world, 0.5)).bodies;
  assert.deepEqual([after.vx, after.vy, after.x, after.y], [1, 1, 32.5, 32.5]);
});

test('kinematic motion follows velocity while static and trigger positions stay fixed', () => {
  const bodies = ['static', 'kinematic', 'trigger'].map((kind, i) =>
    box(i + 1, { kind, x: 32 + 64 * i, vx: 4, vy: -2, gravityScale: 1 }));
  const world = encode(bodies, { gravity: { x: 1, y: 2 } });
  const after = decoded(physicsStep(engine, world)).bodies;
  assert.deepEqual(after.map((b) => [b.x, b.y]), [[32, 32], [100, 30], [160, 32]]);
});

test('a floating body loses an obsolete grounded flag on the next step', () => {
  const world = encode([box(1, { grounded: true })]);
  assert.equal(decoded(physicsStep(engine, world)).bodies[0].grounded, false);
});

test('a zero-duration step resolves an existing overlap without integrating velocity', () => {
  const world = encode([box(1, { vx: -2 }), box(2, { kind: 'static', x: 38 })]);
  const step = physicsStep(engine, world, 0);
  assert.deepEqual(step.contacts, [{ a: 1, b: 2, nx: 1, ny: 0, depth: 2, isTrigger: false }]);
  const [after] = decoded(step).bodies;
  assert.deepEqual([after.x, after.vx], [30, -2]);
});

test('equal-mass elastic colliders exchange velocities and divide penetration', () => {
  const world = encode([box(1, { vx: 1 }), box(2, { x: 40, vx: -1 })]);
  const step = physicsStep(engine, world);
  assert.deepEqual(decoded(step).bodies.map((b) => [b.x, b.vx]), [[32, -1], [40, 1]]);
  assert.equal(step.contacts[0].depth, 2);
});

test('floor contact uses the combined friction and removes downward speed', () => {
  const world = encode([
    box(1, { vx: 4, vy: 2, friction: 0.5, restitution: 0 }),
    box(2, { kind: 'static', y: 40, hx: 32, friction: 0.5 }),
  ]);
  const [player] = decoded(physicsStep(engine, world)).bodies;
  assert.deepEqual([player.vx, player.vy, player.y, player.grounded], [3, 0, 32, true]);
});

test('the broad phase finds overlapping static bodies but the solver ignores the pair', () => {
  const world = encode([box(1, { kind: 'static' }), box(2, { kind: 'static' })]);
  assert.deepEqual(physicsQueryAabb(engine, world, 30, 30, 40, 40), [1, 2]);
  assert.deepEqual(physicsStep(engine, world).contacts, []);
});

test('one-sided layer permission cannot produce a trigger event', () => {
  const world = encode([box(1, { layer: 1, mask: 2 }), box(2, { kind: 'trigger', layer: 2, mask: 4 })]);
  const step = physicsStep(engine, world);
  assert.deepEqual(step.triggers, []);
  assert.deepEqual(decoded(step).activeTriggers, []);
});

test('a transient substep overlap enters once then exits on the next tick', () => {
  const world = encode([box(1, { vx: 32 }), box(2, { kind: 'trigger', x: 48 })]);
  const step = physicsStep(engine, world, 1, 8);
  assert.deepEqual(step.triggers, [{ a: 1, b: 2, phase: 'enter' }]);
  assert.deepEqual(step.contacts, []);
  assert.deepEqual(decoded(step).activeTriggers, [[1, 2]]);
  const next = physicsStep(engine, step.world);
  assert.deepEqual(next.triggers, [{ a: 1, b: 2, phase: 'exit' }]);
  assert.deepEqual(decoded(next).activeTriggers, []);
});

test('trigger state resumes from a decoded snapshot with exits, stays and enters ordered by pair', () => {
  const world = encode([
    box(1), box(2, { kind: 'trigger', x: 110 }), box(3, { kind: 'trigger' }),
    box(4, { x: 72 }), box(5, { kind: 'trigger', x: 72 }),
  ], { activeTriggers: [[1, 3], [1, 2]] });
  const step = physicsStep(engine, encodePhysicsWorld(decodePhysicsWorld(world)));
  assert.deepEqual(step.triggers, [
    { a: 1, b: 2, phase: 'exit' }, { a: 1, b: 3, phase: 'stay' }, { a: 4, b: 5, phase: 'enter' },
  ]);
  assert.deepEqual(decoded(step).activeTriggers, [[1, 3], [4, 5]]);
});

test('boundary-only contact is excluded until one fixed-point unit overlaps', () => {
  const world = encode([box(7)]);
  assert.deepEqual(physicsQueryAabb(engine, world, 36, 30, 40, 34), []);
  assert.deepEqual(physicsQueryAabb(engine, world, 36 - 1 / 65536, 30, 40, 34), [7]);
});

test('a query spanning multiple cells returns a large body once and ignores collision masks', () => {
  const world = encode([box(22, { hx: 24, hy: 24, mask: 0 })], { cellSize: 8 });
  assert.deepEqual(physicsQueryAabb(engine, world, 8, 8, 60, 60), [22]);
});

test('circle broad-phase queries include a bounding-box corner outside the disk', () => {
  const world = encode([box(5, { shape: 'circle', r: 10 })]);
  assert.deepEqual(physicsQueryAabb(engine, world, 40, 40, 41, 41), [5]);
});

test('old and new snapshots can be queried independently after crossing a cell boundary', () => {
  const before = encode([box(1, { vx: 64 })]);
  const after = physicsStep(engine, before).world;
  assert.deepEqual(physicsQueryAabb(engine, before, 28, 28, 36, 36), [1]);
  assert.deepEqual(physicsQueryAabb(engine, after, 28, 28, 36, 36), []);
  assert.deepEqual(physicsQueryAabb(engine, after, 92, 28, 100, 36), [1]);
});

test('equal-cost paths choose the lower row-major waypoint', () => {
  const grid = { width: 2, height: 2, cells: [0, 0, 0, 0] };
  const goal = { x: 1, y: 1 };
  assert.deepEqual(findPath(engine, grid, start, goal), [start, { x: 1, y: 0 }, goal]);
});

test('a diagonal sightline can be clear without a four-way path', () => {
  const grid = { width: 2, height: 2, cells: [0, 1, 1, 0] };
  const goal = { x: 1, y: 1 };
  assert.equal(lineOfSight(engine, grid, start, goal), true);
  assert.deepEqual(findPath(engine, grid, start, goal), []);
});

test('a coincident destination is reachable only when its cell is open', () => {
  const grid = { width: 1, height: 1, cells: [0] };
  assert.deepEqual(findPath(engine, grid, start, start), [start]);
  grid.cells[0] = 2;
  assert.deepEqual(findPath(engine, grid, start, start), []);
  assert.equal(lineOfSight(engine, grid, start, start), false);
});

test('every obstacle arrangement on a 3 by 2 map matches an independent distance table', () => {
  const goal = { x: 2, y: 1 };
  for (let mask = 0; mask < 64; mask++) {
    const cells = Array.from({ length: 6 }, (_, i) => (mask >> i) & 1);
    const grid = { width: 3, height: 2, cells };
    const routes = [[0, 1, 2, 5], [0, 1, 4, 5], [0, 3, 4, 5]];
    const reachable = routes.some((route) => route.every((index) => cells[index] === 0));
    const path = findPath(engine, grid, start, goal);
    assert.equal(path.length, reachable ? 4 : 0, 'mask ' + mask);
    if (reachable) {
      const actual = path.map(({ x, y }) => y * 3 + x);
      assert.ok(routes.some((route) => route.every((index, i) => index === actual[i])));
      assert.ok(actual.every((i) => !cells[i]));
    }
  }
});

test('all six-cell obstacle layouts respect both endpoints and the interior in both directions', () => {
  for (let mask = 0; mask < 64; mask++) {
    const cells = Array.from({ length: 6 }, (_, i) => (mask >> i) & 1);
    const grid = { width: 6, height: 1, cells };
    const goal = { x: 5, y: 0 };
    assert.equal(lineOfSight(engine, grid, start, goal), mask === 0);
    assert.equal(lineOfSight(engine, grid, goal, start), mask === 0);
  }
});

test('dyadic subdivisions agree for free motion up to the maximum substep count', () => {
  const world = encode([box(1, { vx: -2.25, vy: 3.75 })]);
  const expected = encode([box(1, { x: 29.75, y: 35.75, vx: -2.25, vy: 3.75 })]);
  for (const count of [1, 2, 4, 8, 16]) assert.deepEqual(physicsStep(engine, world, 1, count).world, expected);
});

test('seeded signed-space queries agree with strict interval intersection', () => {
  let state = 0x129a4;
  const next = (n) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * n);
  };
  const bodies = Array.from({ length: 32 }, (_, i) => box(i + 1, {
    x: next(160) - 80, y: next(160) - 80, hx: 1 + next(12), hy: 1 + next(12),
  }));
  const world = encode(bodies.slice().reverse(), { originX: -128, originY: -128, cols: 16, rows: 16, cellSize: 16 });
  for (let trial = 0; trial < 64; trial++) {
    const x = next(170) - 85, y = next(170) - 85;
    const right = x + 1 + next(40), bottom = y + 1 + next(40);
    const expected = bodies.filter((b) =>
      b.x - b.hx < right && b.x + b.hx > x && b.y - b.hy < bottom && b.y + b.hy > y
    ).map((b) => b.entity);
    assert.deepEqual(physicsQueryAabb(engine, world, x, y, right, bottom), expected, 'trial ' + trial);
  }
});
