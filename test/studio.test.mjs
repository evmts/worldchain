// Making games: the editor, its warnings, practice, the trace and the practice opponent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Refused, same } from '../web/world.mjs';
import { build, check, describe, edit, inspect, open, practice, suggest, templates, trace } from '../web/studio.mjs';
import * as ref from './ref.mjs';
import { engine } from './solo.mjs';
import { IDLE, assemble, model, practiceId, randomPairs, shapeOf } from './cart.mjs';

const why = (w) => (e) => e instanceof Refused && e.why === w;
const all = templates(engine);
const shown = (draft) => inspect(engine, draft);

test('templates are different games, described in words, without a warning', () => {
  assert.equal(all.length, 6);
  const code = new Set();
  for (const bytes of all) {
    const d = describe(engine, bytes);
    assert.equal(d.kind, 'cartridge');
    assert.ok(d.size === bytes.length && d.size <= 512 && d.cost > 50 && d.cost <= 4096);
    assert.ok(d.rules.length >= 3 && d.rules.every((x) => /^[A-Z].*\.$/.test(x)), d.rules.join(' '));
    assert.deepEqual(check(engine, d.spec), []);
    assert.deepEqual(build(engine, d.spec), bytes);
    assert.deepEqual(d.tiles, [...d.tiles].reverse().map((t) => ({ 2: 3, 3: 2 })[t] ?? t), `${d.name} is fair`);
    // The same board and name still give a different program for each rule set.
    code.add(Buffer.from(build(engine, { ...d.spec, name: 'x', tiles: describe(engine, all[0]).tiles })).toString('hex'));
  }
  assert.equal(code.size, 6);
});

test('a classic map is described and practiced with the original rules', () => {
  const d = describe(engine, ref.MAP);
  assert.deepEqual([d.name, d.kind, d.spec, d.tiles], ['Gem Rush', 'classic', null, [...ref.MAP.slice(4)]]);
  const pairs = randomPairs(ref.rng(21)), game = new ref.Game(practiceId(ref.MAP), ref.MAP);
  for (const [i, frame] of trace(engine, ref.MAP, pairs).entries()) {
    if (i) game.step(...pairs[i - 1]);
    assert.deepEqual({ tick: frame.tick, pawns: frame.pawns, gems: frame.gems }, game.view());
  }
  const bad = ref.MAP.slice();
  bad[4] = 0;
  for (const x of [bad, new Uint8Array(), new Uint8Array(500), new Uint8Array(60000)]) assert.throws(() => describe(engine, x), why('BadMap'));
});

test('a spec needs only a name and tiles, and an invalid one explains itself', () => {
  const { tiles } = describe(engine, all[0]);
  const plain = describe(engine, build(engine, { name: 'Plain', tiles }));
  assert.deepEqual(plain.spec, { name: 'Plain', version: 1, tiles, motion: 'walk', meet: 'block', marks: 'collect', refill: true, points: 1, rival: false, caught: 0, finale: 0, target: 0 });
  assert.equal(describe(engine, build(engine, { name: 'Hunt', tiles, meet: 'chase', marks: 'hold' })).spec.caught, 3);
  const faults = (change) => {
    const spec = { name: 'Plain', tiles, ...change };
    assert.throws(() => build(engine, spec), why('BadMap'), JSON.stringify(change));
    const found = check(engine, spec).filter((p) => p.fatal);
    assert.ok(found.length, JSON.stringify(change));
    return found;
  };
  const board = (f) => tiles.map((t, i) => f(t, i));
  faults({ name: '' }); faults({ name: 'seventeen letters' }); faults({ name: 'caf\u00e9' }); faults({ version: 0 });
  faults({ tiles: board((t) => (t === 2 ? 0 : t)) }); faults({ tiles: board((t, i) => (i === 1 ? 2 : t)) });
  faults({ tiles: board((t) => (t === 4 ? 0 : t)) }); faults({ tiles: board((t) => (t === 0 ? 4 : t)) });
  assert.equal(faults({ tiles: board((t, i) => (i === 1 ? 9 : t)) })[0].cell, 1);
  faults({ points: 0 }); faults({ points: 6 }); faults({ finale: 33 }); faults({ target: 100 });
  faults({ caught: 2 }); faults({ meet: 'chase', caught: 0 }); faults({ marks: 'hold', refill: true });
  assert.throws(() => build(engine, { name: 'Plain', tiles, motion: 'fly' }), RangeError);
  assert.throws(() => build(engine, { name: 'Plain', tiles: tiles.slice(1) }), RangeError);
  // A chase needs no marks.
  build(engine, { name: 'Plain', tiles: board((t) => (t === 4 ? 0 : t)), meet: 'chase' });
});

test('a misspelled field is refused instead of building a game with default rules', () => {
  const { tiles } = describe(engine, all[0]);
  for (const typo of [{ moton: 'slide' }, { mark: 'hold' }, { Points: 5 }, { ' motion': 'slide' }, { constructor: 1 }]) {
    const spec = { name: 'Typo', tiles, ...typo }, [key] = Object.keys(typo);
    for (const use of [build, check]) assert.throws(() => use(engine, spec), (e) => e instanceof RangeError && e.message.startsWith(`${key} is not one of name, version, tiles, motion,`), key);
  }
  // Every documented field still builds, and so does a spec read back from a game or a draft.
  const full = { name: 'Full', version: 3, tiles, motion: 'slide', meet: 'chase', marks: 'collect', refill: true, points: 2, rival: true, caught: 4, finale: 8, target: 20 };
  assert.deepEqual(describe(engine, build(engine, full)).spec, full);
  assert.deepEqual(build(engine, shown(open(engine, all[1])).spec), all[1]);
});

test('warnings come from running the rules: walls, slides and wrapping change what is reachable', () => {
  // The mark in the corner is walled in. Only wrapping reaches it, through the edges.
  const at = (o) => Array.from({ length: 64 }, (_, i) => o[i] ?? 0);
  const tiles = at({ 0: 2, 63: 3, 28: 4, 7: 4, 6: 1, 15: 1 });
  const cells = (motion) => check(engine, { name: 'Walled', tiles, motion }).filter((p) => p.cell !== null).map((p) => p.cell);
  assert.deepEqual(cells('walk'), [7, 7]);
  assert.deepEqual(cells('wrap'), []);
  // Nothing on the way to the middle stops a slide.
  assert.deepEqual(cells('slide'), [7, 28, 7, 28]);
  const near = check(engine, { name: 'Near', tiles: at({ 0: 2, 63: 3, 2: 4 }) });
  assert.deepEqual(near, [{ fatal: false, cell: null, text: 'Seat 0 starts closer to a mark.' }]);
  build(engine, { name: 'Walled', tiles }); // Warnings do not stop a build.
});

test('the editor paints strokes, moves starts, and undoes and redoes every step', () => {
  const first = open(engine, all[0]), at = (d, i) => shown(d).spec.tiles[i];
  assert.deepEqual([shown(first).undo, shown(first).redo, shown(first).problems], [0, 0, []]);
  assert.ok(same(shown(first).bytes, all[0]) && same(shown(first).digest, engine.contentDigest(all[0])));
  const stroke = edit(engine, first, { paint: 1, cells: [0, 1, 2, 3] });
  assert.deepEqual([0, 1, 2, 3].map((i) => at(stroke, i)), [2, 1, 1, 1], 'a stroke leaves the start alone');
  assert.equal(shown(stroke).undo, 1);
  const moved = edit(engine, stroke, { paint: 2, cells: [18] });
  assert.deepEqual([at(moved, 0), at(moved, 18)], [0, 2]);
  const both = edit(engine, moved, { paint: 2, cells: [63] });
  assert.deepEqual(both, moved, 'one start cannot replace the other');
  const back = edit(engine, edit(engine, moved, { undo: true }), { undo: true });
  assert.deepEqual([shown(back).spec, shown(back).undo, shown(back).redo], [shown(first).spec, 0, 2]);
  assert.deepEqual(edit(engine, back, { undo: true }), back, 'nothing left to undo');
  assert.deepEqual(edit(engine, edit(engine, back, { redo: true }), { redo: true }), moved);
  assert.equal(shown(edit(engine, back, { name: 'Other' })).redo, 0, 'a new edit drops the redo steps');
  assert.deepEqual(edit(engine, first, { name: 'Gem Rush' }), first, 'an edit without a change is no step');
  assert.throws(() => edit(engine, first, { paint: 5, cells: [1] }), why('BadInput'));
  assert.throws(() => edit(engine, first, { paint: 1, cells: [64] }), why('BadInput'));
});

test('the editor keeps related options valid and shows a broken draft without losing it', () => {
  let d = open(engine, all[0]);
  d = edit(engine, d, { set: 'meet', to: 'chase' });
  assert.equal(shown(d).spec.caught, 3);
  d = edit(engine, d, { set: 'marks', to: 'hold' });
  assert.equal(shown(d).spec.refill, false);
  d = edit(engine, d, { set: 'marks', to: 'collect' });
  assert.equal(shown(d).spec.refill, true);
  d = edit(engine, d, { set: 'meet', to: 'pass' });
  assert.equal(shown(d).spec.caught, 0);
  d = edit(engine, edit(engine, d, { version: 9 }), { set: 'target', to: 12 });
  assert.deepEqual([shown(d).spec.version, shown(d).spec.target], [9, 12]);
  const broken = edit(engine, d, { name: '' });
  assert.deepEqual([shown(broken).bytes, shown(broken).digest, shown(broken).spec.name], [null, null, '']);
  assert.ok(shown(broken).problems[0].fatal);
  assert.deepEqual(shown(edit(engine, broken, { undo: true })).spec, shown(d).spec);
  // Seventy steps keep the last 64.
  for (let i = 0; i < 70; i++) d = edit(engine, d, { version: 100 + i });
  assert.equal(shown(d).undo, 64);
  for (let i = 0; i < 64; i++) d = edit(engine, d, { undo: true });
  assert.equal(shown(d).spec.version, 105);
});

test('mirroring makes any board fair', () => {
  const r = ref.rng(22);
  for (let k = 0; k < 40; k++) {
    let d = open(engine, all[k % 6]);
    for (let i = 0; i < 12; i++) d = edit(engine, d, { paint: r(5), cells: [r(64)] });
    d = edit(engine, d, { mirror: true });
    const { spec } = shown(d);
    assert.deepEqual(spec.tiles, [...spec.tiles].reverse().map((t) => ({ 2: 3, 3: 2 })[t] ?? t));
    assert.ok(!shown(d).problems.some((p) => /closer/.test(p.text)));
  }
});

test('only games with a spec open in the editor, and a classic map gains one', () => {
  assert.throws(() => open(engine, assemble([IDLE])), why('BadContent'));
  assert.equal(describe(engine, assemble([IDLE])).spec, null);
  const { spec, bytes } = shown(open(engine, ref.MAP));
  assert.deepEqual(spec.tiles, [...ref.MAP.slice(4)]);
  assert.equal(describe(engine, bytes).kind, 'cartridge');
});

test('scrubbing to a tick, practicing that far and the independent rules all agree', () => {
  const r = ref.rng(23);
  for (const bytes of all) {
    const pairs = randomPairs(r), seed = r(1000), frames = trace(engine, bytes, pairs, seed);
    const want = [...model(describe(engine, bytes).spec, practiceId(bytes, seed), pairs)];
    assert.equal(frames.length, 65);
    for (const n of [0, 1, 17, 64]) {
      const v = practice(engine, bytes, pairs.slice(0, n), seed);
      assert.deepEqual(shapeOf(v), want[n]);
      assert.deepEqual(v.root, frames[n].root);
      assert.equal(v.finished, n === 64);
      assert.deepEqual(Object.keys(v).sort(), ['finished', 'gems', 'pawns', 'root', 'tick', 'tiles']);
    }
    // The changes of a frame lead from the state before it to the state after it.
    const purse = [0, 0];
    for (const f of frames) {
      for (const c of f.changes) if (c.table === 'purse' && c.data) purse[c.entity - 1] = new DataView(c.data.buffer, c.data.byteOffset).getUint32(0, true);
      assert.deepEqual(f.pawns.map((p) => p.gems), purse);
      if (f.tick) assert.ok(f.changes.every((c) => ['steer', 'collect', 'respawn', 'tick'].includes(c.system)));
    }
  }
  assert.throws(() => practice(engine, all[0], Array(65).fill([0, 0])), why('TooLong'));
  assert.throws(() => practice(engine, all[0], [[5, 0]]), why('BadInput'));
});

test('the practice opponent beats an idle rival in every game, from either seat', () => {
  for (const bytes of [...all, ref.MAP]) for (const seat of [0, 1]) {
    const pairs = [];
    for (let i = 0; i < 64; i++) { const a = suggest(engine, bytes, pairs, seat); pairs.push(seat ? [0, a] : [a, 0]); }
    const { pawns } = practice(engine, bytes, pairs);
    assert.ok(pawns[seat].gems > pawns[1 - seat].gems, `${describe(engine, bytes).name}, seat ${seat}: ${pawns.map((p) => p.gems)}`);
  }
});
