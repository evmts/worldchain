import test from 'node:test';
import assert from 'node:assert/strict';
import { build, check, describe, open, practice, trace } from '../web/studio.mjs';
import { board, cart, change, draft, engine, spec, view } from './studio-workflow-fixture.mjs';

const seed = Number(process.env.STUDIO_SEED ?? 20261227) >>> 0;
function random(offset) {
  let value = (seed + offset) >>> 0;
  return n => {
    value = (Math.imul(1664525, value) + 1013904223) >>> 0;
    return Math.floor(value / 4294967296 * n);
  };
}

test('all 27 movement, meeting and scoring choices yield compatible automatic defaults', () => {
  for (const motion of ['walk', 'slide', 'wrap']) {
    for (const meet of ['block', 'pass', 'chase']) {
      for (const marks of ['collect', 'hold', 'contest']) {
        const options = { motion, meet, marks };
        const game = cart(options);
        const actual = describe(engine, game).spec;
        assert.equal(actual.caught, meet === 'chase' ? 3 : 0);
        assert.equal(actual.refill, marks === 'collect');
        assert.deepEqual(cart({ ...options, caught: actual.caught, refill: actual.refill }), game);
      }
    }
  }
});

test('every byte-sized points setting has the documented fatality classification', () => {
  for (let points = 0; points <= 254; points++) {
    const problems = check(engine, spec({ points }));
    assert.equal(problems.some(p => p.fatal), points < 1 || points > 5, String(points));
  }
});

test('all 64 possible blue homes are retained when mirrored', () => {
  for (let home = 0; home < 64; home++) {
    const red = (home + 1) % 64;
    const base = draft({ tiles: board({ [home]: 2, [red]: 3 }), meet: 'chase' });
    const { tiles } = view(change(base, { mirror: true })).spec;
    assert.deepEqual(tiles, board({ [home]: 2, [63 - home]: 3 }));
  }
});

test('all 25 starting action pairs keep both seats within the board at a wrapped edge', () => {
  const game = cart({ motion: 'wrap', meet: 'pass', refill: false });
  const blue = [0, 56, 8, 7, 1], red = [63, 55, 7, 62, 56];
  for (let a = 0; a < 5; a++) for (let b = 0; b < 5; b++) {
    const { pawns } = practice(engine, game, [[a, b]]);
    assert.deepEqual(pawns.map(p => p.y * 8 + p.x), [blue[a], red[b]]);
  }
});

test('seeded strokes agree with a board model across moves and overwrites', () => {
  const next = random(1);
  const tiles = board();
  let state = draft();
  for (let step = 0; step < 64; step++) {
    const paint = next(5);
    const cells = Array.from({ length: 1 + next(8) }, () => next(64));
    for (const cell of cells) {
      if (tiles[cell] === 2 || tiles[cell] === 3) continue;
      if (paint === 2 || paint === 3) tiles[tiles.indexOf(paint)] = 0;
      tiles[cell] = paint;
    }
    state = change(state, { paint, cells });
    assert.deepEqual(view(state).spec.tiles, tiles, 'step ' + step);
  }
});

test('seeded edits, no-ops and branching follow an independent version timeline', () => {
  const next = random(2);
  let state = draft();
  const past = [], future = [];
  let version = 1;
  for (let i = 0; i < 100; i++) {
    const action = next(4);
    if (action === 0) {
      state = change(state, { undo: true });
      if (past.length) { future.push(version); version = past.pop(); }
    } else if (action === 1) {
      state = change(state, { redo: true });
      if (future.length) { past.push(version); version = future.pop(); }
    } else {
      const replacement = 1 + next(5);
      state = change(state, { version: replacement });
      if (replacement !== version) {
        past.push(version);
        if (past.length > 64) past.shift();
        version = replacement;
        future.length = 0;
      }
    }
    const shown = view(state);
    assert.deepEqual([shown.spec.version, shown.undo, shown.redo], [version, past.length, future.length], 'step ' + i);
  }
});

test('seeded generated games retain their score settings after export and reopen', () => {
  const next = random(3);
  for (let i = 0; i < 24; i++) {
    const expected = spec({
      version: 1 + next(65535), motion: 'walk', marks: 'hold', refill: false,
      meet: 'chase', caught: 1 + next(5), points: 1 + next(5), rival: Boolean(next(2)),
      target: next(100), finale: next(33),
    });
    const bytes = build(engine, expected);
    const result = view(open(engine, bytes));
    assert.deepEqual(result.spec, expected);
    assert.deepEqual(result.bytes, bytes);
  }
});

test('without refills, scored points and remaining marks account for the original supply', () => {
  const next = random(4);
  const tiles = board({ 0: 2, 1: 4, 9: 4, 26: 4, 37: 4, 54: 4, 62: 4, 63: 3 });
  const game = cart({ tiles, points: 3, refill: false, motion: 'wrap' });
  for (let i = 0; i < 6; i++) {
    const actions = [[4, 3], ...Array.from({ length: 31 }, () => [next(5), next(5)])];
    for (const frame of trace(engine, game, actions, i)) {
      const awarded = frame.pawns[0].gems + frame.pawns[1].gems;
      assert.equal(awarded + 3 * frame.gems.length, 18);
    }
  }
});
