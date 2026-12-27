import test from 'node:test';
import assert from 'node:assert/strict';
import { physicsStep, physicsQueryAabb, findPath, lineOfSight } from '../web/pong.mjs';

// Independent ABI fixture builders. Avoid using the production Reader or encoder.
function words(...values) {
  const data = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => data.writeUInt32LE(v >>> 0, 4 * i));
  return data;
}

const bytes = (...parts) => new Uint8Array(Buffer.concat(parts));
const sample = Uint8Array.of(12, 34, 56);
const framed = bytes(words(3), sample);
const emptyStep = words(0, 0, 0);
const grid = { width: 3, height: 2, cells: [0, 1, 0, 0, 0, 0] };
const start = { x: 2, y: 0 };
const goal = { x: 1, y: 1 };

function recording(output) {
  return {
    call(operation, ...parts) {
      this.op = operation;
      this.data = bytes(...parts);
      return new Uint8Array(output);
    },
  };
}

test('step request frames the exact world view and defaults to one tick', () => {
  const engine = recording(emptyStep);
  physicsStep(engine, Uint8Array.of(0, ...sample, 0).subarray(1, 4));
  assert.equal(engine.op, 87);
  assert.deepEqual(engine.data, bytes(framed, words(65536, 1)));
});

test('step passes fractional time and an integer substep count in separate words', () => {
  const engine = recording(emptyStep);
  physicsStep(engine, sample, 0.125, 8);
  assert.deepEqual(engine.data, bytes(framed, words(8192, 8)));
});

test('step separates the variable-length world result from the event lists', () => {
  const response = bytes(framed, words(0, 0));
  assert.deepEqual(physicsStep(recording(response), sample), { world: sample, contacts: [], triggers: [] });
});

test('contact decoding converts signed normals and fractional penetration to pixels', () => {
  const reply = bytes(words(0, 1, 8, 17, -65536, 0, 24576), Uint8Array.of(0), words(0));
  assert.deepEqual(physicsStep(recording(reply), sample).contacts, [
    { a: 8, b: 17, nx: -1, ny: 0, depth: 0.375, isTrigger: false },
  ]);
});

test('adjacent contacts use an unpadded flag and independent field offsets', () => {
  const reply = bytes(words(0, 2, 1, 2, 0, 65536, 1), Uint8Array.of(1),
    words(3, 4, 0, -65536, 65536), Uint8Array.of(0), words(0));
  const { contacts } = physicsStep(recording(reply), sample);
  assert.equal(contacts[0].isTrigger, true);
  assert.deepEqual(contacts[1], { a: 3, b: 4, nx: 0, ny: -1, depth: 1, isTrigger: false });
});

test('step maps all trigger phase tags without regrouping the event stream', () => {
  const reply = bytes(words(0, 0, 3), words(2, 5), Uint8Array.of(2),
    words(2, 7), Uint8Array.of(0), words(4, 8), Uint8Array.of(1));
  assert.deepEqual(physicsStep(recording(reply), sample).triggers, [
    { a: 2, b: 5, phase: 'exit' }, { a: 2, b: 7, phase: 'enter' }, { a: 4, b: 8, phase: 'stay' },
  ]);
});

test('a short returned world is rejected before reading event counts', () => {
  assert.throws(() => physicsStep(recording(bytes(words(4), sample)), sample), /short read/);
});

test('an incomplete final trigger cannot be mistaken for a complete step', () => {
  assert.throws(() => physicsStep(recording(words(0, 0, 1, 1, 2)), sample), RangeError);
});

test('step rejects bytes left after the trigger list', () => {
  assert.throws(() => physicsStep(recording(words(0, 0, 0, 1)), sample), /trailing physicsStep bytes/);
});

test('step preserves engine errors for callers that distinguish refusal reasons', () => {
  const refusal = new Error('No simulation result');
  assert.throws(() => physicsStep({ call() { throw refusal; } }, sample), (err) => err === refusal);
});

test('query bounds use signed pixels in minX, minY, maxX, maxY order', () => {
  const engine = recording(words(0));
  physicsQueryAabb(engine, sample, -2.5, -0.25, 5, 1.5);
  assert.equal(engine.op, 88);
  assert.deepEqual(engine.data, bytes(framed, words(-163840, -16384, 327680, 98304)));
});

test('query replies keep entity identifiers unsigned', () => {
  const engine = recording(words(3, 0, 0x80000000, 0xffffffff));
  assert.deepEqual(physicsQueryAabb(engine, sample, 0, 0, 1, 1), [0, 2147483648, 4294967295]);
});

test('a query cannot silently drop the last declared entity', () => {
  assert.throws(() => physicsQueryAabb(recording(words(2, 5)), sample, 0, 0, 1, 1), RangeError);
});

test('query rejects a spare entity outside the declared list', () => {
  assert.throws(() => physicsQueryAabb(recording(words(1, 5, 9)), sample, 0, 0, 1, 1), /trailing physicsQueryAabb/);
});

test('path request serializes rectangular dimensions and endpoints as grid coordinates', () => {
  const engine = recording(words(0));
  findPath(engine, grid, start, goal);
  assert.equal(engine.op, 89);
  assert.deepEqual(engine.data, bytes(words(3, 2, 6), Uint8Array.from(grid.cells), words(2, 0, 1, 1)));
});

test('path decoding preserves turns and both endpoints', () => {
  const engine = recording(words(3, 2, 0, 2, 1, 1, 1));
  assert.deepEqual(findPath(engine, grid, start, goal), [start, { x: 2, y: 1 }, goal]);
});

test('partial waypoint pairs are rejected', () => {
  assert.throws(() => findPath(recording(words(1, 2)), grid, start, goal), RangeError);
});

test('an empty path with trailing coordinates is rejected', () => {
  assert.throws(() => findPath(recording(words(0, 1, 2)), grid, start, goal), /trailing findPath/);
});

test('line of sight consumes only the selected byte view of the grid', () => {
  const engine = recording([1]);
  const cells = Uint8Array.of(99, ...grid.cells, 77).subarray(1, 7);
  assert.equal(lineOfSight(engine, { ...grid, cells }, start, goal), true);
  assert.equal(engine.op, 90);
  assert.deepEqual(engine.data, bytes(words(3, 2, 6), Uint8Array.from(grid.cells), words(2, 0, 1, 1)));
});

test('a zero line-of-sight response is false even for a nonempty buffer', () => {
  assert.equal(lineOfSight(recording([0]), grid, start, goal), false);
});
