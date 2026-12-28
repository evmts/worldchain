// Bindings for building and trying games. See API.md. Blood makes every decision: this file
// turns objects into bytes and back.
import { Reader, blob, cat, list, u8, u32 } from './world.mjs';

const text = new TextEncoder(), untext = new TextDecoder();
const u16 = (n) => cat(u32(n)).slice(0, 2);
const string = (r) => untext.decode(r.blob());
const pairList = (pairs) => list(pairs.map((p) => Uint8Array.from(p)));

const ON_OFF = [false, true];
/** Spec options in their encoded order. A list names the values, and `null` marks a number. */
const OPTIONS = Object.entries({
  motion: ['walk', 'slide', 'wrap'], meet: ['block', 'pass', 'chase'], marks: ['collect', 'hold', 'contest'],
  refill: ON_OFF, points: null, rival: ON_OFF, caught: null, finale: null, target: null,
});
const FIELDS = ['name', 'version', 'tiles', ...OPTIONS.map(([key]) => key)];
/** Tells Blood to pick the value that fits the other options. */
const DEFAULT = 255;

function byteOf(value, what) {
  if (!Number.isInteger(value) || value < 0 || value > 254) throw new RangeError(`${what} must be a small whole number`);
  return value;
}

function optionByte([key, names], value) {
  if (value === undefined) return DEFAULT;
  if (!names) return byteOf(value, key);
  const at = names.indexOf(value);
  if (at < 0) throw new RangeError(`${key} must be one of ${names.join(', ')}`);
  return at;
}

function encodeSpec(spec) {
  // The encoding has no room for other fields. Dropping one would build a game with other rules.
  const unknown = Object.keys(spec).find((key) => !FIELDS.includes(key));
  if (unknown !== undefined) throw new RangeError(`${unknown} is not one of ${FIELDS.join(', ')}`);
  const { name, version = 1, tiles } = spec;
  if (tiles?.length !== 64) throw new RangeError('tiles must list 64 numbers');
  if (!Number.isInteger(version) || version < 0 || version > 65535) throw new RangeError('version must be 1 to 65535');
  return cat(
    u16(version), blob(text.encode(name)), Uint8Array.from(tiles, (t) => byteOf(t, 'a tile')),
    Uint8Array.from(OPTIONS, (o) => optionByte(o, spec[o[0]])),
  );
}

const readOptions = (r) => Object.fromEntries(OPTIONS.map(([key, names]) => {
  const x = r.u8();
  return [key, names ? names[x] ?? x : x];
}));

function readSpec(r) {
  const version = r.u16(), name = string(r), tiles = [...r.take(64)];
  return { name, version, tiles, ...readOptions(r) };
}

const readProblem = (r) => {
  const fatal = r.u8() === 1, cell = r.u8();
  return { fatal, cell: cell === 255 ? null : cell, text: string(r) };
};

/** Games to start from, as cartridges ready to publish. */
export const templates = (engine) => new Reader(engine.call(40)).many((r) => r.blob());

/** What a game is and how it plays. Accepts a cartridge or a `GEM1` map. */
export function describe(engine, bytes) {
  const r = new Reader(engine.call(41, blob(bytes)));
  const kind = ['classic', 'cartridge'][r.u8()], version = r.u16(), name = string(r), tiles = [...r.take(64)], cost = r.u32();
  const spec = r.u8() ? { name, version, tiles: [...tiles], ...readOptions(r) } : null;
  return { name, version, tiles, kind, spec, digest: r.take(32), rules: r.many(string), size: bytes.length, cost };
}

/** Compiles a spec to a cartridge. The same spec always gives the same bytes. */
export const build = (engine, spec) => engine.call(42, encodeSpec(spec)).slice();

/** Why `build` would refuse a spec, and warnings about its board. */
export const check = (engine, spec) => new Reader(engine.call(43, encodeSpec(spec))).many(readProblem);

/** The match after `pairs.length` ticks, shaped like `Engine.sessionView`. */
export function practice(engine, bytes, pairs = [], seed = 0) {
  const r = new Reader(engine.call(44, blob(bytes), u32(seed), pairList(pairs)));
  return { tick: r.u32(), finished: r.u8() === 1, root: r.take(32), ...engine.match(r.blob()) };
}

/** One frame per tick, from the setup to the last pair. */
export function trace(engine, bytes, pairs, seed = 0) {
  const systems = new Map(engine.systems.match.map((s) => [s.id, s.name]));
  const types = new Map([[0, 'entity'], ...engine.types.map((t) => [t.id, t.name])]);
  const change = (r) => ({ system: systems.get(r.u16()), table: types.get(r.u16()), entity: r.u32(), data: r.u8() ? r.blob() : null });
  return new Reader(engine.call(45, blob(bytes), u32(seed), pairList(pairs))).many((r) => {
    const actions = [r.u8(), r.u8()], changes = r.many(change), root = r.take(32);
    return { actions, changes, root, ...engine.match(r.blob()) };
  }).map((frame, tick) => ({ tick, ...frame }));
}

/** A move for `seat` in any game, or 0 to stay. */
export const suggest = (engine, bytes, pairs, seat, seed = 0) => engine.call(46, blob(bytes), u32(seed), pairList(pairs), u8(seat))[0];

/** Starts an editor draft from a cartridge or a `GEM1` map. */
export const open = (engine, bytes) => engine.call(48, blob(bytes)).slice();

function encodeCommand(c) {
  if ('paint' in c) return cat(u8(1), u8(byteOf(c.paint, 'a tile')), list(c.cells.map((x) => u8(byteOf(x, 'a cell')))));
  if ('set' in c) {
    const at = OPTIONS.findIndex(([key]) => key === c.set);
    if (at < 0) throw new RangeError(`no option is called ${c.set}`);
    return cat(u8(2), u8(at), u8(optionByte(OPTIONS[at], c.to)));
  }
  if ('name' in c) return cat(u8(3), blob(text.encode(c.name)));
  if ('version' in c) return cat(u8(4), u16(c.version));
  if (c.mirror) return u8(5);
  if (c.undo) return u8(6);
  if (c.redo) return u8(7);
  throw new RangeError('unknown editor command');
}

/** The next draft. The one passed in stays usable. */
export const edit = (engine, draft, command) => engine.call(49, blob(draft), blob(encodeCommand(command))).slice();

/** What an editor shows for a draft. */
export function inspect(engine, draft) {
  const r = new Reader(engine.call(50, blob(draft)));
  const spec = readSpec(r), undo = r.u32(), redo = r.u32(), problems = r.many(readProblem), built = r.blob();
  const bytes = built.length ? built : null;
  return { spec, undo, redo, problems, bytes, digest: bytes && engine.contentDigest(bytes) };
}
