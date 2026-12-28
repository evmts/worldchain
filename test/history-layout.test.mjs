// Generated histories against the byte layouts that journals, checkpoints and match files rely on.
// Expected bytes are built here with DataView. Every failure names its seed and frame lengths.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Reader, blob, cat, frames, u32, unframes } from '../web/world.mjs';

const EDGES = [0, 1, 3, 4, 127, 128, 255, 256, 257];
const WORDS = [0, 1, 255, 256, 65_535, 65_536, 2 ** 31 - 1, 2 ** 31, 2 ** 32 - 1];

/** Mulberry32: `r(n)` is an integer below n. */
function random(seed) {
  return (n) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor(((t ^ (t >>> 14)) >>> 0) / 2 ** 32 * n);
  };
}

const text = (b) => Buffer.from(b).toString('hex');
const texts = (xs) => xs.map(text);
const word = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
const join = (...xs) => new Uint8Array(Buffer.concat(xs));
const prefixed = (b) => join(word(b.length), b);
const bytes = (r, n) => Uint8Array.from({ length: n }, () => r(256));

/** Frames of awkward sizes. Some hold an earlier history's framing, which must stay opaque. */
function history(r) {
  const out = [];
  for (let n = r(12); n > 0; n--) {
    if (out.length && r(4) === 0) out.push(join(...out.slice(-2).map(prefixed)));
    else out.push(bytes(r, r(2) ? EDGES[r(EDGES.length)] : r(40)));
  }
  return out;
}

const cases = function* (count) {
  for (let seed = 1; seed <= count; seed++) {
    const r = random(seed), items = history(r);
    yield { r, items, at: `seed ${seed}, lengths [${items.map((x) => x.length)}]` };
  }
};

test('generated histories keep every frame, its order and its little-endian length', () => {
  assert.deepEqual(unframes(frames([])), []);
  for (const { items, at } of cases(150)) {
    const before = texts(items), packed = frames(items), body = join(...items.map(prefixed));
    assert.equal(text(packed.slice(packed.length - body.length)), text(body), at);
    assert.deepEqual(texts(unframes(packed)), before, at);
    assert.deepEqual(texts(items), before, `${at}: input changed`);
  }
  const large = bytes(random(7), 65_537);
  assert.deepEqual(texts(unframes(frames([large, word(9)]))), texts([large, word(9)]));
});

test('every division of the same bytes is a different history', () => {
  const data = Uint8Array.from([0, 0, 0, 1, 0, 0, 0]), seen = new Set();
  const total = 2 ** (data.length - 1);
  for (let mask = 0; mask < total; mask++) {
    const parts = [];
    let from = 0;
    for (let i = 1; i <= data.length; i++) {
      if (i < data.length && !(mask >> (i - 1) & 1)) continue;
      parts.push(data.slice(from, i));
      from = i;
    }
    for (const items of [parts, [new Uint8Array(), ...parts], [...parts, new Uint8Array()]]) {
      const packed = frames(items);
      assert.deepEqual(texts(unframes(packed)), texts(items), `division ${mask}, ${items.length} frames`);
      seen.add(text(packed));
    }
  }
  assert.equal(seen.size, total * 3);
});

test('a reader resuming from any cursor rebuilds the same history', () => {
  for (const { r, items, at } of cases(60)) {
    for (let from = 0; from <= items.length; from++) {
      const held = items.slice(0, from), cursors = [from];
      while (held.length < items.length) {
        const page = unframes(frames(items.slice(held.length, held.length + 1 + r(4))));
        held.push(...page);
        assert.ok(held.length > cursors.at(-1), `${at}: no progress after cursors ${cursors}`);
        cursors.push(held.length);
      }
      assert.deepEqual(texts(held), texts(items), `${at}, cursors ${cursors}`);
    }
  }
});

test('a saved record reads back field by field and leaves exactly its history', () => {
  for (const { r, items, at } of cases(100)) {
    const fields = Array.from({ length: 4 }, () => WORDS[r(WORDS.length)]);
    const session = bytes(r, EDGES[r(EDGES.length)]);
    const head = join(...fields.map(word), prefixed(session));
    const saved = cat(...fields.map(u32), blob(session), frames(items));
    assert.equal(text(saved.slice(0, head.length)), text(head), at);
    // Read through a view into a larger buffer, where an ignored byteOffset would show.
    const pad = 1 + r(7), outer = join(new Uint8Array(pad).fill(255), saved, new Uint8Array(3).fill(255));
    const reader = new Reader(outer.subarray(pad, pad + saved.length));
    assert.deepEqual(fields.map(() => reader.u32()), fields, at);
    assert.equal(text(reader.blob()), text(session), at);
    assert.equal(reader.at, head.length, at);
    assert.deepEqual(texts(unframes(reader.b.slice(reader.at))), texts(items), at);
  }
});
