// Cartridges: what the validator admits, that Blood runs it exactly as another WebAssembly
// engine does, and that the compiler builds the rules API.md describes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Reader, Refused, blob, cat, hex, list, u32 } from '../web/world.mjs';
import { build, describe, practice, templates, trace } from '../web/studio.mjs';
import * as ref from './ref.mjs';
import { engine } from './solo.mjs';
import { I, IDLE, L, STEP, assemble, blood, combinations, inputs, model, native, note, practiceId, program, randomPairs, randomSpec, section, shapeOf } from './cart.mjs';

const why = (w) => (e) => e instanceof Refused && e.why === w;
const valid = (b) => { try { new WebAssembly.Module(b); return true; } catch { return false; } };
const admitted = (b) => { try { describe(engine, b); return true; } catch (e) { assert.ok(why('BadMap')(e), String(e.why ?? e)); return false; } };
const GOLDEN = ['58b647ecc6d1cf6e', 'bf2ac8c3832a30ca', '9b13ef71c53a8fb9', '00c115bf3ae176c0', 'a4059e9c6bffb31b', '35af4d002ed2327f'];
const BOARD = describe(engine, templates(engine)[0]).tiles;

function agree(bytes, r, rounds) {
  const run = native(bytes);
  for (let i = 0; i < rounds; i++) {
    const x = inputs(r);
    assert.deepEqual(blood(bytes, x), run(x), `${hex(bytes)} ${JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? String(v) : v))}`);
  }
}

test('every rule combination runs in Blood exactly as in the host WebAssembly engine', () => {
  const r = ref.rng(1);
  let n = 0, most = 0;
  for (const spec of combinations(BOARD)) {
    const bytes = build(engine, spec);
    most = Math.max(most, bytes.length);
    agree(bytes, r, 6);
    n++;
  }
  assert.equal(n, 576);
  assert.ok(most <= 512, String(most));
});

test('every rule combination plays the rules in API.md, tick by tick', () => {
  const r = ref.rng(2);
  for (const spec of combinations(BOARD)) {
    const bytes = build(engine, spec), pairs = randomPairs(r), seed = r(1000);
    const want = [...model(spec, practiceId(bytes, seed), pairs)];
    assert.deepEqual(trace(engine, bytes, pairs, seed).map(shapeOf), want, JSON.stringify(spec));
  }
});

test('random boards and options play the rules in API.md, in Blood and in the host engine', () => {
  const seen = { moved: 0, crowded: 0, reached: 0, caught: 0 };
  for (let k = 1; k <= 400; k++) {
    const r = ref.rng(k), spec = randomSpec(r), at = `rng(${k}) ${JSON.stringify(spec)}`;
    const bytes = build(engine, spec), pairs = randomPairs(r), seed = r(1000);
    const want = [...model(spec, practiceId(bytes, seed), pairs)];
    assert.deepEqual(trace(engine, bytes, pairs, seed).map(shapeOf), want, at);
    agree(bytes, r, 2);
    const cells = want.map((s) => s.pawns.map((p) => p.y * 8 + p.x)), [p, q] = cells[0];
    if (p !== 0 && q !== 63) seen.moved++;
    if (want[0].gems.length > 8) seen.crowded++;
    if (spec.target > 10 && Math.max(...want[64].pawns.map((s) => s.gems)) >= spec.target) seen.reached++;
    // Without marks only a catch scores.
    if (!want[0].gems.length && want[64].pawns.some((s) => s.gems)) seen.caught++;
  }
  // The generator still reaches what a fixed board and a few option values cannot.
  assert.ok(seen.moved > 300 && seen.crowded > 100 && seen.reached > 20 && seen.caught > 0, JSON.stringify(seen));
});

test('random programs over the whole instruction subset agree with the host engine', () => {
  const r = ref.rng(3), used = new Set();
  let ran = 0;
  while (ran < 1500) {
    const mine = new Set(), bytes = program(r, mine);
    if (bytes.length > 512) continue;
    assert.ok(valid(bytes), 'the generator only makes valid modules');
    assert.ok(admitted(bytes), hex(bytes));
    agree(bytes, r, 4);
    for (const op of mine) used.add(op);
    ran++;
  }
  // Six control, three local, two constant, 25 for each width and three conversions.
  assert.equal(used.size, 6 + 3 + 2 + 25 + 25 + 3, 'every admitted instruction except `end` ran');
});

test('mutated modules are refused with BadMap, or stay valid and still agree', () => {
  const r = ref.rng(4);
  let kept = 0, refused = 0;
  for (let i = 0; i < 600; i++) {
    const good = program(r);
    if (good.length > 512) continue;
    for (let k = 0; k < 20; k++) {
      const bytes = good.slice(0, r(12) ? good.length : r(good.length));
      for (let j = r(3); j >= 0 && bytes.length; j--) bytes[r(bytes.length)] = r(256);
      if (bytes.length === 68 || !admitted(bytes)) { refused++; continue; }
      assert.ok(valid(bytes), `admitted an invalid module ${hex(bytes)}`);
      agree(bytes, r, 2);
      kept++;
    }
  }
  assert.ok(kept > 500 && refused > 2000, `${kept} kept, ${refused} refused`);
});

test('a studio game with any altered byte of code is refused, and any other change is another game', () => {
  for (const good of templates(engine)) {
    const code = 10 + good[9]; // The custom section holds the name, the board and the options.
    const before = hex(engine.contentDigest(good));
    for (let i = 0; i < good.length; i++) for (const flip of [1, 0x80, 0xff]) {
      const bytes = good.slice();
      bytes[i] ^= flip;
      if (!admitted(bytes)) continue;
      assert.ok(i < code, `byte ${i} of the code changed and the game was still admitted`);
      const d = describe(engine, bytes);
      assert.deepEqual(build(engine, d.spec), bytes);
      assert.notEqual(hex(d.digest), before);
    }
    for (let n = 0; n < good.length; n++) assert.ok(!admitted(good.slice(0, n)));
    assert.ok(!admitted(cat(good, Uint8Array.of(0))));
  }
});

test('valid WebAssembly outside the subset is refused', () => {
  const f = (code, extra = {}) => ({ ...STEP, ...extra, code: [...code, ...IDLE.code] });
  const memory = section(5, [1, 0, 1]);
  const helper = (code) => ({ params: [], results: [I], code });
  // Ten calls to a function that makes ten calls, five levels deep.
  const deep = [helper([0x41, 1])];
  for (let k = 0; k < 5; k++) deep.push(helper([0x41, 0, ...Array.from({ length: 10 }, () => [0x10, k, 0x6a]).flat()]));
  const cases = {
    'a loop': assemble([f([0x03, 0x40, 0x0b])]),
    'an endless loop': assemble([f([0x03, 0x40, 0x0c, 0, 0x0b])]),
    'a branch': assemble([f([0x02, 0x40, 0x0c, 0, 0x0b])]),
    'unreachable': assemble([f([0x20, 0, 0x04, 0x40, 0x00, 0x0b])]),
    'nop': assemble([f([0x01])]),
    'division': assemble([f([0x20, 0, 0x20, 1, 0x6e, 0x1a])]),
    'remainder': assemble([f([0x20, 7, 0x20, 8, 0x82, 0x1a])]),
    'floats': assemble([f([0x43, 0, 0, 0, 0, 0x1a])]),
    'a float local': assemble([f([], { locals: [[1, 0x7d]] })]),
    'recursion': assemble([f([0x20, 0, 0x04, 0x40, 0x20, 0, 0x20, 1, 0x20, 2, 0x20, 3, 0x20, 4, 0x20, 5, 0x20, 6, 0x20, 7, 0x20, 8, 0x20, 9, 0x10, 0, 0x1a, 0x1a, 0x1a, 0x1a, 0x1a, 0x0b])]),
    'a call to a later function': assemble([{ params: [], results: [I], code: [0x10, 1] }, { params: [], results: [I], code: [0x41, 1] }, IDLE]),
    'too much work': assemble([...deep, f([0x10, 5, 0x1a])]),
    'memory': assemble([IDLE], { middle: memory }),
    'memory access': assemble([f([0x41, 0, 0x28, 2, 0, 0x1a])], { middle: memory }),
    'a global': assemble([IDLE], { middle: section(6, [1, I, 0, 0x41, 0, 0x0b]) }),
    'a second custom section': assemble([IDLE], { after: section(0, [1, 0x61]) }),
    'another export name': assemble([IDLE], { name: 'tick' }),
    'another signature': assemble([{ params: STEP.params, results: [I], code: [0x20, 0] }]),
    'code after return': assemble([f([]), { ...STEP, code: [...IDLE.code, 0x0f, 0x41, 0, 0x1a] }]),
  };
  cases['a start function'] = assemble([{ params: [], results: [], code: [] }, IDLE], { late: section(8, [0]) });
  const plain = assemble([IDLE]);
  const padded = [...plain];
  padded.splice(9, 1, padded[9] | 0x80, 0); // The same length in two bytes.
  cases['a padded integer'] = Uint8Array.from(padded);
  for (const [name, bytes] of Object.entries(cases)) {
    assert.ok(valid(bytes), `${name} should be valid WebAssembly`);
    assert.throws(() => describe(engine, bytes), why('BadMap'), name);
  }
  assert.ok(admitted(plain), 'the control is admitted');
  assert.throws(() => describe(engine, assemble([IDLE], { info: note({ name: 'x'.repeat(16) }), after: section(0, [1, ...Array(600).fill(0)]) })), why('BadMap'));
});

test('a board that no match could use is refused', () => {
  const bad = (info) => assert.throws(() => describe(engine, assemble([IDLE], { info: note(info) })), why('BadMap'));
  bad({ version: 0 });
  bad({ name: '' }); bad({ name: ' x' }); bad({ name: 'x ' }); bad({ name: 'x\ny' }); bad({ name: 'x'.repeat(17) });
  bad({ p: 63 }); bad({ q: 64 }); bad({ p: 200 });
  bad({ walls: 1n }); bad({ marks: 1n << 63n }); bad({ walls: 1n << 20n }); bad({ marks: (1n << 18n) - 2n });
  assert.ok(admitted(assemble([IDLE], { info: note({ marks: (1n << 17n) - 2n }) })), 'sixteen marks fit');
});

test('whatever a cartridge returns, the match state stays legal', () => {
  // p = -1, q = 64, both scores -1, a mark on every cell.
  const bytes = assemble([{ ...STEP, code: [0x41, 0x7f, 0x41, 0xc0, 0, 0x41, 0x7f, 0x41, 0x7f, 0x42, 0x7f] }], { info: note({ walls: 0b110n }) });
  const v = practice(engine, bytes, Array(64).fill([0, 0]));
  assert.deepEqual(v.pawns, [{ x: 7, y: 7, gems: 999 }, { x: 0, y: 0, gems: 999 }]);
  assert.equal(v.gems.length, 62);
  assert.ok(v.finished && !v.gems.some((g) => g.y === 0 && (g.x === 1 || g.x === 2)));
});

test('each template has one fixed hash, and practice commits to independently checked roots', () => {
  const r = ref.rng(5);
  const ids = templates(engine).map((b) => createHash('sha256').update('wc/bytes\0').update(b).digest('hex'));
  // A new hash here means every published copy of that game now differs from its template.
  assert.deepEqual(ids.map((x) => x.slice(0, 16)), GOLDEN);
  for (const [i, bytes] of templates(engine).entries()) {
    assert.equal(hex(describe(engine, bytes).digest), ids[i]);
    const pairs = randomPairs(r, 30);
    const raw = new Reader(engine.call(44, blob(bytes), u32(9), list(pairs.map((p) => Uint8Array.from(p)))));
    assert.equal(raw.u32(), 30);
    raw.u8();
    const root = raw.take(32), world = raw.blob();
    assert.deepEqual(ref.roots(world, 'match').state, root);
    assert.deepEqual(practice(engine, bytes, pairs, 9).root, root);
  }
});
