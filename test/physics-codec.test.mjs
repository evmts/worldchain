import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BODY_KIND, SHAPE_KIND, FX_SCALE, encodePhysicsWorld, decodePhysicsWorld, fromFx, toFx,
} from '../web/pong.mjs';

const box = (entity, fields = {}) => ({ entity, kind: 'static', shape: 'box', hx: 4, hy: 7, ...fields });
const roundTrip = (input) => decodePhysicsWorld(encodePhysicsWorld(input));
const body = (fields, rawFx = false) => roundTrip({ bodies: [box(1, fields)], rawFx }).bodies[0];

test('a display pixel is exactly 65536 signed fixed-point units', () => {
  assert.equal(FX_SCALE, 65536);
  assert.equal(toFx(-1.25), -81920);
  assert.equal(fromFx(1), 1 / 65536);
});

test('half-unit ties round toward positive infinity for both signs', () => {
  assert.equal(toFx(1.5 / 65536), 2);
  assert.equal(toFx(-1.5 / 65536), -1);
});

test('sub-resolution negative values canonicalize to positive zero', () => {
  assert.equal(toFx(-0.25 / 65536), 0);
  assert.equal(toFx(-0), 0);
});

test('the signed Q16.16 endpoints survive conversion without clipping', () => {
  assert.equal(toFx(-32768), -2147483648);
  assert.equal(toFx(32768 - 1 / 65536), 2147483647);
  assert.equal(fromFx(-2147483648), -32768);
  assert.equal(fromFx(2147483647), 32768 - 1 / 65536);
});

test('an empty world encodes a complete default grid and two empty lists', () => {
  assert.equal(Buffer.from(encodePhysicsWorld()).toString('hex'),
    '00000000000000000000000000000000' + '00004000' + '10000000' + '0c000000' + '0000000000000000');
});

test('decoding a hand-written grid distinguishes signed fields from unsigned dimensions', () => {
  const bytes = Buffer.from('0080ffff004000000000fdff0080020000001000070000000b0000000000000000000000', 'hex');
  assert.deepEqual(decodePhysicsWorld(bytes), {
    gravity: { x: -0.5, y: 0.25 }, originX: -3, originY: 2.5, cellSize: 16,
    cols: 7, rows: 11, bodies: [], activeTriggers: [],
  });
});

test('raw grid quantities are not multiplied by the display scale again', () => {
  const world = roundTrip({
    rawFx: true, gravity: { x: -1, y: 32768 }, originX: 65536, originY: -131072, cellSize: 524288,
  });
  assert.deepEqual(world.gravity, { x: -1 / 65536, y: 0.5 });
  assert.deepEqual([world.originX, world.originY, world.cellSize], [1, -2, 8]);
});

test('body records have a 47-byte stride and no alignment padding', () => {
  const bytes = encodePhysicsWorld({ bodies: [box(2), box(9)], activeTriggers: [[2, 9]] });
  assert.equal(bytes.length, 32 + 2 * 47 + 4 + 8);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(view.getUint32(32 + 47, true), 9);
  assert.equal(view.getUint32(32 + 94, true), 1);
});

test('the body wire record follows the little-endian Wasm ABI', () => {
  const bytes = encodePhysicsWorld({ rawFx: true, bodies: [box(0x12345678, {
    kind: 'dynamic', shape: 'circle', x: 1, y: -2, vx: 3, vy: -4, r: 5,
    restitution: 6, friction: 7, layer: 0x1280, mask: 0x3490, gravityScale: -8, grounded: true,
  })] });
  assert.equal(Buffer.from(bytes.subarray(32, 79)).toString('hex'),
    '785634120201' + '01000000feffffff03000000fcffffff' +
    '05000000050000000600000007000000' + '80129034f8ffffff01');
});

test('sparse body options supply a stationary elastic collider', () => {
  assert.deepEqual(body({}), {
    entity: 1, kind: 'static', shape: 'box', x: 0, y: 0, vx: 0, vy: 0, hx: 4, hy: 7,
    restitution: 1, friction: 0, layer: 1, mask: 65535, gravityScale: 0, grounded: false,
  });
});

test('raw worlds still default restitution to a full fixed-point unit', () => {
  assert.equal(body({ hx: 65536, hy: 65536 }, true).restitution, 1);
});

test('zero-valued material and collision flags override nonzero defaults', () => {
  const b = body({ restitution: 0, layer: 0, mask: 0 });
  assert.deepEqual([b.restitution, b.layer, b.mask], [0, 0, 0]);
});

test('position aliases fall back per component and preserve explicit zero', () => {
  const b = body({ x: 0, pos: { x: 11, y: -2.25 } });
  assert.deepEqual([b.x, b.y], [0, -2.25]);
});

test('velocity aliases combine nested and flat fields independently', () => {
  const b = body({ vel: { x: -7.5, y: 4 }, vy: 0 });
  assert.deepEqual([b.vx, b.vy], [-7.5, 0]);
});

test('null component values inherit the editor vector', () => {
  const b = body({ x: null, vy: null, pos: { x: 2 }, vel: { y: 6 } });
  assert.deepEqual([b.x, b.y, b.vx, b.vy], [2, 0, 0, 6]);
});

test('circle radius overrides both stored half-extents', () => {
  const b = body({ shape: 'circle', r: 3.75 });
  assert.deepEqual([b.hx, b.hy], [3.75, 3.75]);
});

test('a numeric circle with only hx uses it on both axes', () => {
  const b = body({ shape: SHAPE_KIND.circle, hx: 3, hy: undefined });
  assert.deepEqual([b.shape, b.hx, b.hy], ['circle', 3, 3]);
});

test('a circle decoded with explicit half-extents keeps both when re-encoded', () => {
  const b = body({ shape: 'circle', hx: 6, hy: 5 });
  assert.deepEqual([b.hx, b.hy], [6, 5]);
});

test('a box ignores radius metadata and keeps its non-square footprint', () => {
  const b = body({ r: 99 });
  assert.deepEqual([b.hx, b.hy], [4, 7]);
});

test('a single fixed-point quantum survives in each material channel', () => {
  const b = body({ friction: 1, restitution: 65535, gravityScale: -1 }, true);
  assert.deepEqual([b.friction, b.restitution, b.gravityScale], [1 / 65536, 65535 / 65536, -1 / 65536]);
});

test('collision layers and masks keep their unsigned high bits', () => {
  const b = body({ layer: 0x8000, mask: 0xff01 });
  assert.deepEqual([b.layer, b.mask], [32768, 65281]);
});

test('body sorting compares unsigned numeric identifiers, including the top bit', () => {
  const ids = [0xffff_ffff, 10, 0, 2, 0x8000_0000];
  const out = roundTrip({ bodies: ids.map((id) => box(id)) });
  assert.deepEqual(out.bodies.map((b) => b.entity), [0, 2, 10, 0x8000_0000, 0xffff_ffff]);
});

test('trigger sorting breaks first-entity ties by the second numeric id', () => {
  const activeTriggers = [[10, 11], [2, 11], [1, 10], [2, 3]];
  assert.deepEqual(roundTrip({ activeTriggers }).activeTriggers, [[1, 10], [2, 3], [2, 11], [10, 11]]);
});

test('canonicalization never sorts caller-owned arrays in place', () => {
  const bodies = Object.freeze([Object.freeze(box(2)), Object.freeze(box(1)), Object.freeze(box(3))]);
  const activeTriggers = Object.freeze([Object.freeze([2, 3]), Object.freeze([1, 2])]);
  const output = roundTrip({ bodies, activeTriggers });
  assert.deepEqual(bodies.map((b) => b.entity), [2, 1, 3]);
  assert.deepEqual(output.activeTriggers, [[1, 2], [2, 3]]);
});

test('decoding a byte subview respects both its offset and its length', () => {
  const bytes = encodePhysicsWorld({ bodies: [box(7)] });
  const packet = new Uint8Array(bytes.length + 9).fill(0xff);
  packet.set(bytes, 3);
  assert.deepEqual(decodePhysicsWorld(packet.subarray(3, 3 + bytes.length)), decodePhysicsWorld(bytes));
});

test('a decoded world is independent of later changes to the transport buffer', () => {
  const bytes = encodePhysicsWorld({ bodies: [box(1), box(2)], activeTriggers: [[1, 2]] });
  const out = decodePhysicsWorld(bytes);
  bytes.fill(0);
  assert.equal(out.bodies[1].entity, 2);
  assert.deepEqual(out.activeTriggers, [[1, 2]]);
});

test('mutating one decoded view cannot affect another view of the same packet', () => {
  const bytes = encodePhysicsWorld({ bodies: [box(3)] });
  const first = decodePhysicsWorld(bytes);
  const second = decodePhysicsWorld(bytes);
  first.bodies[0].x = 25;
  first.gravity.x = 7;
  assert.equal(second.bodies[0].x, 0);
  assert.equal(second.gravity.x, 0);
});

test('an incomplete body cannot consume the enclosing packet beyond its view', () => {
  const bytes = encodePhysicsWorld({ bodies: [box(1)] });
  assert.throws(() => decodePhysicsWorld(bytes.subarray(0, 78)), RangeError);
});

test('an incomplete active pair is rejected even after all bodies decoded', () => {
  const bytes = encodePhysicsWorld({ bodies: [box(1), box(2)], activeTriggers: [[1, 2]] });
  assert.throws(() => decodePhysicsWorld(bytes.slice(0, -1)), RangeError);
});

test('a valid world followed by unrelated bytes is not accepted as one record', () => {
  const packet = Uint8Array.from([...encodePhysicsWorld(), 0, 0]);
  assert.throws(() => decodePhysicsWorld(packet), /trailing physics world bytes/);
});

test('every signed 16-bit fraction round trips around three integral pixel anchors', () => {
  for (const base of [-32000, 0, 32000]) {
    for (let low = 0; low <= 65535; low++) {
      const raw = base * 65536 + low;
      assert.equal(toFx(fromFx(raw)), raw);
    }
  }
});

test('all public kind and shape combinations have identical numeric and named encodings', () => {
  for (const [kind, k] of Object.entries(BODY_KIND)) {
    for (const [shape, s] of Object.entries(SHAPE_KIND)) {
      const named = encodePhysicsWorld({ bodies: [box(1, { kind, shape, r: 3 })] });
      const numeric = encodePhysicsWorld({ bodies: [box(1, { kind: k, shape: s, r: 3 })] });
      assert.deepEqual(numeric, named);
      const decoded = decodePhysicsWorld(named).bodies[0];
      assert.deepEqual([decoded.kind, decoded.shape], [kind, shape]);
    }
  }
});
