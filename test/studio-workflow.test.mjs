import test from 'node:test';
import assert from 'node:assert/strict';
import { DOWN, LEFT, RIGHT, STAY, UP } from '../web/world.mjs';
import { build, check, describe, open, practice, suggest, trace } from '../web/studio.mjs';
import { board, cart, change, draft, engine, spec, view } from './studio-workflow-fixture.mjs';

const rules = options => describe(engine, cart(options)).rules.join(' ');
const faults = options => check(engine, spec(options)).filter(p => p.fatal);
const markCount = n => board({ 0: 2, 63: 3, ...Object.fromEntries(Array.from({ length: n }, (_, i) => [i + 1, 4])) });
const undo = { undo: true }, redo = { redo: true };

test('an author can use the full printable name and version range together', () => {
  const { name, version } = describe(engine, cart({ name: 'A Game: Level 16', version: 65535 }));
  assert.deepEqual([name, version], ['A Game: Level 16', 65535]);
});

test('leading and trailing spaces are diagnosed rather than silently removed', () => {
  for (const name of [' Game', 'Game ']) {
    const [issue] = faults({ name });
    assert.equal(issue.cell, null);
    assert.match(issue.text, /no space/);
  }
});

test('the editor can repair a control character in an unfinished title', () => {
  const invalid = change(draft(), { name: 'My\tGame' });
  assert.equal(view(invalid).bytes, null);
  assert.equal(view(invalid).spec.name, 'My\tGame');
  assert.deepEqual(view(change(invalid, { name: 'My Game' })).bytes, cart({ name: 'My Game' }));
});

test('out-of-range versions cannot wrap when encoding a spec', () => {
  for (const version of [-1, 1.5, 65536]) assert.throws(() => cart({ version }), /version must be/);
});

test('reserved option byte is distinct from an omitted field', () => {
  assert.throws(() => cart({ target: 255 }), /target must be/);
  assert.equal(describe(engine, cart({ target: undefined })).spec.target, 0);
});

test('a fractional brush coordinate cannot be rounded into a nearby cell', () => {
  assert.throws(() => change(draft(), { paint: 1, cells: [1.5] }), /a cell must be/);
});

test('boolean rule choices reject numeric substitutes', () => {
  assert.throws(() => cart({ refill: 1 }), /refill must be one of/);
  assert.throws(() => cart({ rival: 0 }), /rival must be one of/);
});

test('explicit undefined restores context-sensitive rule defaults', () => {
  const config = describe(engine, cart({ marks: 'contest', meet: 'chase', caught: undefined, refill: undefined })).spec;
  assert.deepEqual([config.caught, config.refill], [3, false]);
});

test('typed boards and ordinary arrays compile to identical cartridges', () => {
  const tiles = board();
  assert.deepEqual(cart({ tiles: Uint8Array.from(tiles) }), cart({ tiles }));
});

test('the published mark capacity admits sixteen marks and refuses the next', () => {
  assert.deepEqual(faults({ tiles: markCount(16) }), []);
  assert.match(faults({ tiles: markCount(17) })[0].text, /at most 16/);
});

test('each nonexistent tile gets its own board coordinate', () => {
  const tiles = board();
  tiles[2] = 8;
  tiles[58] = 9;
  assert.deepEqual(faults({ tiles }).map(p => p.cell), [2, 58]);
});

test('a single check reports independent scoring errors without reachability noise', () => {
  const problems = check(engine, spec({ points: 6, target: 100, finale: 33, tiles: board({ 0: 2, 1: 4, 63: 3 }) }));
  assert.equal(problems.length, 3);
  assert.ok(problems.every(p => p.fatal && p.cell === null));
  for (const term of ['mark', 'target', 'finale']) assert.ok(problems.some(p => p.text.includes(term)));
});

test('paying the rival suppresses the closer-to-a-mark advantage warning', () => {
  const tiles = board({ 0: 2, 1: 4, 63: 3 });
  assert.ok(check(engine, spec({ tiles })).some(p => p.text.includes('closer')));
  assert.deepEqual(check(engine, spec({ tiles, rival: true })), []);
});

test('the human description reflects customized scoring and ending conditions', () => {
  const text = rules({ points: 5, refill: false, rival: true, finale: 32, target: 99 });
  assert.match(text, /opponent 5, once/);
  assert.match(text, /double for the last 32 ticks/);
  assert.match(text, /first to 99 wins/);
});

test('chase and contest explanations include their independent conditions', () => {
  const text = rules({ meet: 'chase', caught: 5, marks: 'contest' });
  assert.match(text, /catch scores 5/);
  assert.match(text, /Nobody scores while both stand on marks/);
});

test('editable tiles and the display preview are independent arrays', () => {
  const description = describe(engine, cart());
  description.spec.tiles[1] = 1;
  assert.equal(description.tiles[1], 4);
  description.tiles[2] = 4;
  assert.equal(description.spec.tiles[2], 0);
});

test('a painted start travels to the final available cell of a stroke', () => {
  const { spec: state, undo: steps } = view(change(draft(), { paint: 3, cells: [5, 4, 0] }));
  assert.deepEqual([state.tiles[0], state.tiles[4], state.tiles[5], state.tiles[63]], [2, 3, 0, 0]);
  assert.equal(steps, 1);
});

test('repeated brush hits are equivalent to visiting each cell once', () => {
  const first = draft();
  assert.deepEqual(change(first, { paint: 4, cells: [8, 9, 8, 9] }), change(first, { paint: 4, cells: [8, 9] }));
});

test('an empty stroke preserves the entire redo stack', () => {
  const paused = change(draft(), { version: 2 }, undo);
  assert.deepEqual(change(paused, { paint: 1, cells: [] }), paused);
});

test('erasing a region protects both starts while removing the last marks', () => {
  const after = view(change(draft(), { paint: 0, cells: [0, 1, 62, 63] }));
  assert.deepEqual(after.spec.tiles, board({ 0: 2, 63: 3 }));
  assert.equal(after.bytes, null);
  assert.match(after.problems[0].text, /nobody can score/);
});

test('changing to chase repairs a markless board without repainting', () => {
  const empty = change(draft(), { paint: 0, cells: [1, 62] });
  const chase = view(change(empty, { set: 'meet', to: 'chase' }));
  assert.deepEqual(chase.bytes, cart({ tiles: board({ 0: 2, 63: 3 }), meet: 'chase' }));
});

test('an invalid final cell cannot partially apply the rest of a stroke', () => {
  const first = draft(), copy = first.slice();
  assert.throws(() => change(first, { paint: 1, cells: [5, 6, 64] }), { why: 'BadInput' });
  assert.deepEqual(first, copy);
});

test('moving a start over a wall clears the previous home to floor', () => {
  const first = change(draft(), { paint: 1, cells: [23] });
  const moved = change(first, { paint: 2, cells: [23] });
  const tiles = view(moved).spec.tiles;
  assert.deepEqual([tiles[0], tiles[23]], [0, 2]);
  assert.deepEqual(view(change(moved, undo)).spec, view(first).spec);
});

test('mirror copies the upper half over conflicting lower artwork', () => {
  const d = change(draft(), { paint: 1, cells: [9] }, { paint: 4, cells: [54, 55] }, { mirror: true });
  const tiles = view(d).spec.tiles;
  assert.deepEqual([tiles[9], tiles[54], tiles[55]], [1, 1, 0]);
});

test('mirror retains a blue home below the midpoint and relocates red', () => {
  const result = view(change(draft(), { paint: 2, cells: [48] }, { mirror: true }));
  assert.deepEqual(result.spec.tiles, board({ 1: 4, 15: 3, 48: 2, 62: 4 }));
});

test('the second mirror creates no extra history entry', () => {
  const once = change(draft(), { paint: 1, cells: [10] }, { mirror: true });
  assert.deepEqual(change(once, { mirror: true }), once);
});

test('undo restores a manually selected catch bonus together with chase mode', () => {
  const d = draft({ meet: 'chase', caught: 5 });
  const after = change(d, { set: 'meet', to: 'block' });
  assert.equal(view(after).spec.caught, 0);
  assert.deepEqual(view(change(after, undo)).spec, view(d).spec);
});

test('resetting a points override to automatic restores the normal score', () => {
  const after = view(change(draft({ points: 4 }), { set: 'points' }));
  assert.equal(after.spec.points, 1);
  assert.deepEqual(after.bytes, cart());
});

test('an incompatible refill edit remains recoverable by switching scoring modes', () => {
  const broken = change(draft({ marks: 'hold' }), { set: 'refill', to: true });
  assert.match(view(broken).problems[0].text, /Only collected/);
  assert.deepEqual(view(change(broken, { set: 'marks', to: 'collect' })).bytes, cart());
});

test('unrelated edits leave an explicitly disabled refill unchanged', () => {
  const state = view(change(draft({ refill: false }), { set: 'motion', to: 'wrap' }, { set: 'target', to: 7 }));
  assert.equal(state.spec.refill, false);
});

test('redo can deliberately revisit an invalid draft', () => {
  const invalid = change(draft(), { version: 0 });
  const restored = change(invalid, undo);
  assert.deepEqual(view(restored).bytes, cart());
  assert.deepEqual(change(restored, redo), invalid);
  assert.equal(view(invalid).bytes, null);
});

test('redo beyond the latest version does not mutate history', () => {
  const current = change(draft(), { version: 300 });
  assert.deepEqual(change(current, redo), current);
});

test('forked edits can be saved independently from the same source draft', () => {
  const initial = draft();
  const a = change(initial, { name: 'Branch A' });
  const b = change(initial, { name: 'Branch B' });
  assert.deepEqual(view(a).bytes, cart({ name: 'Branch A' }));
  assert.deepEqual(view(b).bytes, cart({ name: 'Branch B' }));
  assert.deepEqual(view(initial).bytes, cart());
});

test('reopening a compiled game starts a fresh history while preserving edits', () => {
  const before = view(change(draft(), { name: 'Travel' }, { version: 513 }, { set: 'points', to: 2 }));
  const after = view(open(engine, before.bytes));
  assert.deepEqual(after.spec, before.spec);
  assert.deepEqual([after.undo, after.redo], [0, 0]);
});

test('unknown option names and unsupported commands give different diagnostics', () => {
  const d = draft();
  assert.throws(() => change(d, { set: 'speed', to: 2 }), /no option is called speed/);
  assert.throws(() => change(d, { rotate: true }), /unknown editor command/);
});

const play = (options, pairs) => practice(engine, build(engine, spec(options)), pairs);
const cells = frame => frame.pawns.map(({ x, y }) => y * 8 + x);
const scores = frame => frame.pawns.map(p => p.gems);
const idle = [STAY, STAY];
const converging = board({ 0: 2, 1: 4, 2: 3 });

test('wrap connects both axes at opposite corners', () => {
  assert.deepEqual(cells(play({ motion: 'wrap', meet: 'pass' }, [[UP, RIGHT]])), [56, 56]);
});

test('a wrapped move still respects the wall at the destination', () => {
  const tiles = board({ 0: 2, 7: 1, 8: 4, 63: 3 });
  assert.deepEqual(cells(play({ tiles, motion: 'wrap' }, [[LEFT, STAY]])), [0, 63]);
});

test('a slide stops at the nearer mark before the wall', () => {
  const tiles = board({ 0: 2, 4: 4, 6: 1, 63: 3 });
  const end = play({ tiles, motion: 'slide', refill: false }, [[RIGHT, STAY]]);
  assert.deepEqual(cells(end), [4, 63]);
  assert.deepEqual(scores(end), [1, 0]);
});

test('a new slide can leave a held mark', () => {
  const tiles = board({ 0: 2, 4: 4, 6: 1, 63: 3 });
  const end = play({ tiles, motion: 'slide', marks: 'hold' }, [[RIGHT, STAY], [RIGHT, STAY]]);
  assert.deepEqual(cells(end), [5, 63]);
  assert.deepEqual(scores(end), [1, 0]);
});

test('block mode cancels both moves before scoring a shared destination', () => {
  const end = play({ tiles: converging }, [[RIGHT, LEFT]]);
  assert.deepEqual(cells(end), [0, 2]);
  assert.deepEqual(scores(end), [0, 0]);
  assert.equal(end.gems.length, 1);
});

test('pass mode awards both visitors but refills a shared mark only once', () => {
  const end = play({ tiles: converging, meet: 'pass' }, [[RIGHT, LEFT]]);
  assert.deepEqual(cells(end), [1, 1]);
  assert.deepEqual(scores(end), [1, 1]);
  assert.equal(end.gems.length, 1);
  assert.notDeepEqual(end.gems[0], { x: 1, y: 0 });
});

test('a swap triggers a chase catch and returns both pawns home', () => {
  const tiles = board({ 0: 2, 1: 3 });
  const end = play({ tiles, meet: 'chase', caught: 4 }, [[RIGHT, LEFT]]);
  assert.deepEqual(cells(end), [0, 1]);
  assert.deepEqual(scores(end), [4, 0]);
});

test('chase changes the scoring seat exactly halfway through the match', () => {
  const tiles = board({ 0: 2, 1: 3 });
  const pairs = [...Array(31).fill(idle), [RIGHT, LEFT], [RIGHT, LEFT]];
  const frames = trace(engine, cart({ tiles, meet: 'chase' }), pairs);
  assert.deepEqual(scores(frames[32]), [3, 0]);
  assert.deepEqual(scores(frames[33]), [3, 3]);
});

test('a rival mark pays the other player even if they stood still', () => {
  const end = play({ rival: true, points: 5, refill: false }, [[RIGHT, STAY], idle]);
  assert.deepEqual(scores(end), [0, 5]);
  assert.equal(end.gems.length, 1);
});

test('contest resumes scoring as soon as one seat leaves its mark', () => {
  const frames = trace(engine, cart({ marks: 'contest', points: 3 }), [[RIGHT, LEFT], idle, [LEFT, STAY]]);
  assert.deepEqual(scores(frames[2]), [0, 0]);
  assert.deepEqual(scores(frames[3]), [0, 3]);
});

test('a one-tick finale doubles only the last held-mark payment', () => {
  const frames = trace(engine, cart({ marks: 'hold', finale: 1 }), [[RIGHT, STAY], ...Array(63).fill(idle)]);
  assert.deepEqual(scores(frames[63]), [63, 0]);
  assert.deepEqual(scores(frames[64]), [65, 0]);
});

test('reaching a target freezes further moves without shortening the clock', () => {
  const end = play({ target: 2, points: 3, refill: false }, [[RIGHT, STAY], [DOWN, LEFT], idle]);
  assert.deepEqual(cells(end), [1, 63]);
  assert.deepEqual(scores(end), [3, 0]);
  assert.equal(end.tick, 3);
  assert.equal(end.finished, false);
});

test('trace records submitted actions even when movement is blocked', () => {
  const frames = trace(engine, cart(), [[UP, DOWN]]);
  assert.deepEqual(frames.map(f => f.actions), [idle, [UP, DOWN]]);
  assert.deepEqual(cells(frames[1]), cells(frames[0]));
});

test('branching practice at a shared tick leaves the original replay usable', () => {
  const bytes = cart({ refill: false });
  const pairs = [[DOWN, STAY], [RIGHT, STAY]];
  const frames = trace(engine, bytes, pairs);
  const alternate = practice(engine, bytes, [pairs[0], [UP, STAY]]);
  assert.deepEqual(cells(alternate), [0, 63]);
  assert.deepEqual(cells(frames[2]), [9, 63]);
  assert.deepEqual(frames[1].pawns, practice(engine, bytes, pairs.slice(0, 1)).pawns);
});

test('practice suggestions reject an absent third seat', () => {
  assert.throws(() => suggest(engine, cart(), [], 2), { why: 'BadInput' });
});
