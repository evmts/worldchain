// Independent views of a cartridge, for tests: a small WebAssembly assembler, the host's own
// WebAssembly engine, and the studio's rules written again over plain objects.
import { blob, u32 } from '../web/world.mjs';
import { describe } from '../web/studio.mjs';
import * as ref from './ref.mjs';
import { engine } from './solo.mjs';

export const I = 0x7f, L = 0x7e;
export const STEP = { params: [I, I, I, I, I, I, I, L, L, L], results: [I, I, I, I, L] };
export const u64 = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt.asUintN(64, BigInt(n)), true); return b; };
export const uleb = (n) => { const out = []; do { out.push((n & 127) | (n > 127 ? 128 : 0)); n >>>= 7; } while (n); return out; };
export function sleb(n) {
  const out = [];
  for (let x = BigInt(n); ;) {
    const b = Number(x & 127n);
    x >>= 7n;
    if ((x === 0n && b < 64) || (x === -1n && b > 63)) return [...out, b];
    out.push(b | 128);
  }
}
export const section = (id, body) => [id, ...uleb(body.length), ...body];
const vector = (xs) => [...uleb(xs.length), ...xs.flat()];

/** The custom section of a cartridge that names no studio options. */
export const note = ({ name = 'By hand', version = 1, walls = 0n, marks = 1n << 20n, p = 0, q = 63 } = {}) =>
  [2, 0x77, 0x63, version & 255, version >> 8, name.length, ...Buffer.from(name), ...u64(walls), ...u64(marks), p, q];

/** `funcs` are `{ params, results, locals, code }`. The last one is exported. */
export function assemble(funcs, { info = note(), name = 'step', middle = [], late = [], after = [] } = {}) {
  const types = funcs.map((f) => [0x60, ...vector(f.params), ...vector(f.results)]);
  const bodies = funcs.map((f) => { const b = [...vector((f.locals ?? []).map(([n, t]) => [...uleb(n), t])), ...f.code, 0x0b]; return [...uleb(b.length), ...b]; });
  return Uint8Array.from([
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...section(0, info), ...section(1, vector(types)), ...section(3, vector(funcs.map((_, i) => [i]))),
    ...middle, ...section(7, [1, name.length, ...Buffer.from(name), 0, funcs.length - 1]), ...late, ...section(10, vector(bodies)), ...after,
  ]);
}

/** A step that changes nothing. */
export const IDLE = { ...STEP, code: [0x20, 3, 0x20, 4, 0x20, 5, 0x20, 6, 0x20, 8] };

export const wallsOf = (bytes) => describe(engine, bytes).tiles.reduce((b, t, i) => (t === 1 ? b | 1n << BigInt(i) : b), 0n);

/** One raw step in the host's WebAssembly engine. */
export function native(bytes) {
  const { step } = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports;
  const walls = wallsOf(bytes);
  return ({ words, marks, rnd }) => {
    const r = step(...words, BigInt.asIntN(64, walls), BigInt.asIntN(64, marks), BigInt.asIntN(64, rnd));
    return r.map((x) => (typeof x === 'bigint' ? BigInt.asUintN(64, x) : BigInt(x >>> 0)));
  };
}

/** The same step in Blood. */
export function blood(bytes, { words, marks, rnd }) {
  const r = engine.call(47, blob(bytes), ...words.map(u32), u64(marks), u64(rnd));
  const v = new DataView(r.buffer, r.byteOffset, r.byteLength);
  return [0, 1, 2, 3, 4].map((i) => v.getBigUint64(i * 8, true));
}

export const word64 = (r) => BigInt(r(2 ** 16)) << 48n | BigInt(r(2 ** 24)) << 24n | BigInt(r(2 ** 24));
/** Ordinary boards most of the time, and now and then numbers no host would pass. */
export function inputs(r) {
  const wild = r(4) === 0;
  const big = () => r(2) * 2 ** 31 + r(2 ** 31);
  const words = wild ? [big(), r(256), r(256), big(), big(), big(), big()] : [r(64), r(5), r(5), r(64), r(64), r(120), r(120)];
  return { words, marks: r(3) ? word64(r) & word64(r) & word64(r) : word64(r), rnd: word64(r) };
}

export const practiceId = (bytes, seed = 0) => ref.h('wc/practice', ref.h('wc/bytes', bytes), u32(seed));

/** The rules of API.md, written from its text alone. Yields the state after every pair. */
export function* model(spec, id, pairs) {
  const wall = (c) => spec.tiles[c] === 1;
  const home = [spec.tiles.indexOf(2), spec.tiles.indexOf(3)];
  let marks = new Set(spec.tiles.flatMap((t, i) => (t === 4 ? [i] : [])));
  let at = [...home], score = [0, 0];
  const D = [[0, 0], [0, -1], [0, 1], [-1, 0], [1, 0]];
  const one = (c, a) => {
    let x = c % 8 + D[a][0], y = (c >> 3) + D[a][1];
    if (spec.motion === 'wrap') { x = (x + 8) % 8; y = (y + 8) % 8; } else if (x < 0 || y < 0 || x > 7 || y > 7) return c;
    return wall(y * 8 + x) ? c : y * 8 + x;
  };
  const move = (c, a) => {
    let to = one(c, a);
    while (spec.motion === 'slide' && !marks.has(to) && one(to, a) !== to) to = one(to, a);
    return to;
  };
  const shape = (tick) => ({ tick, pawns: at.map((c, i) => ({ x: c % 8, y: c >> 3, gems: score[i] })), gems: [...marks].sort((a, b) => a - b) });
  yield shape(0);
  for (const [tick, pair] of pairs.entries()) {
    if (!spec.target || Math.max(...score) < spec.target) {
      let to = pair.map((a, i) => move(at[i], a));
      if (spec.meet !== 'pass' && (to[0] === to[1] || (to[0] === at[1] && to[1] === at[0]))) {
        if (spec.meet === 'chase') { score[tick < 32 ? 0 : 1] += spec.caught; to = [...home]; } else to = [...at];
      }
      at = to;
      const on = at.map((c) => marks.has(c));
      const worth = spec.points * (tick >= 64 - spec.finale ? 2 : 1);
      on.forEach((hit, i) => { if (hit && !(spec.marks === 'contest' && on[1 - i])) score[spec.rival ? 1 - i : i] += worth; });
      if (spec.marks === 'collect') {
        const taken = new Set(at.filter((c) => marks.has(c)));
        for (const c of taken) marks.delete(c);
        const luck = ref.h('wc/cart', id, u32(tick));
        const lost = on[0] && on[1] && at[0] === at[1] ? [0] : [0, 1].filter((i) => on[i]);
        if (spec.refill) for (const i of lost) {
          const free = Array.from({ length: 64 }, (_, k) => (luck[i] + k) % 64).find((c) => !wall(c) && !marks.has(c) && !at.includes(c));
          if (free !== undefined) marks.add(free);
        }
      }
    }
    yield shape(tick + 1);
  }
}

/** Frames of a trace in the shape `model` yields. */
export const shapeOf = (f) => ({ tick: f.tick, pawns: f.pawns, gems: f.gems.map((g) => g.y * 8 + g.x).sort((a, b) => a - b) });

export const randomPairs = (r, n = 64) => Array.from({ length: n }, () => [r(5), r(5)]);

/** Every rule combination, on one board. */
export function* combinations(tiles) {
  for (const motion of ['walk', 'slide', 'wrap']) for (const meet of ['block', 'pass', 'chase']) for (const [marks, refill] of [['collect', true], ['collect', false], ['hold', false], ['contest', false]])
    for (const rival of [false, true]) for (const [finale, points] of [[0, 1], [32, 5], [0, 3], [7, 1]]) for (const target of [0, 9])
      yield { name: 'Every rule', version: 7, tiles, motion, meet, marks, refill, points, rival, caught: meet === 'chase' ? 3 : 0, finale, target };
}

/** Any valid spec: every option over its whole range, on a random board. */
export function randomSpec(r) {
  const pick = (xs) => xs[r(xs.length)];
  const meet = pick(['block', 'pass', 'chase']), marks = pick(['collect', 'hold', 'contest']);
  return {
    name: 'Any rule', version: 1 + r(65535), tiles: [...ref.randomTiles(r, meet === 'chase' ? 0 : 1, 16)],
    motion: pick(['walk', 'slide', 'wrap']), meet, marks, refill: marks === 'collect' && r(2) === 1, points: 1 + r(5),
    rival: r(2) === 1, caught: meet === 'chase' ? 1 + r(5) : 0, finale: r(33), target: r(3) ? 1 + r(99) : 0,
  };
}

/** A random well-typed program. Adds each instruction it uses to `used`. */
export function program(r, used = new Set()) {
  const pick = (xs) => xs[r(xs.length)];
  const op = (x) => { used.add(x); return x; };
  const span = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
  const OPS = {
    [I]: [[[I], [0x45, 0x67, 0x68, 0x69]], [[I, I], [...span(0x46, 0x4f), 0x6a, 0x6b, 0x6c, ...span(0x71, 0x78)]], [[L], [0x50, 0xa7]], [[L, L], span(0x51, 0x5a)]],
    [L]: [[[L], [0x79, 0x7a, 0x7b]], [[L, L], [0x7c, 0x7d, 0x7e, ...span(0x83, 0x8a)]], [[I], [0xac, 0xad]]],
  };
  const funcs = [];
  for (let k = r(4); k >= 0; k--) {
    const { params, results } = k ? { params: Array.from({ length: r(4) }, () => pick([I, L])), results: Array.from({ length: 1 + r(2) }, () => pick([I, L])) } : STEP;
    const extra = [[1 + r(2), I], [1 + r(2), L]];
    const vars = [...params, ...extra.flatMap(([n, t]) => Array(n).fill(t))];
    const local = (t) => pick(vars.flatMap((v, i) => (v === t ? [i] : [])));
    const constant = (t) => (t === I ? [op(0x41), ...sleb(BigInt.asIntN(32, word64(r) >> BigInt(r(64))))] : [op(0x42), ...sleb(BigInt.asIntN(64, word64(r) >> BigInt(r(64))))]);
    const expr = (t, d) => {
      const n = d <= 0 ? r(2) : r(12);
      if (n === 0) return constant(t);
      if (n === 1) return [op(0x20), local(t)];
      if (n === 2) return [...expr(t, d - 1), op(0x22), local(t)];
      if (n === 3) return [...expr(t, d - 1), ...expr(t, d - 1), ...expr(I, d - 1), op(0x1b)];
      if (n === 4) return [...expr(I, d - 1), op(0x04), t, ...block(d - 1), ...expr(t, d - 1), op(0x05), ...(r(6) ? expr(t, d - 1) : leave(d - 1)), 0x0b];
      const callee = funcs.findIndex((f) => f.results.length === 1 && f.results[0] === t && r(2));
      if (n === 5 && callee >= 0) return [...funcs[callee].params.flatMap((p) => expr(p, d - 2)), op(0x10), callee];
      const [ins, ops] = pick(OPS[t]);
      return [...ins.flatMap((i) => expr(i, d - 1)), op(pick(ops))];
    };
    const leave = (d) => [...results.flatMap((t) => expr(t, d - 1)), op(0x0f)];
    const statement = (d) => {
      const t = pick([I, L]);
      if (r(3)) return [...expr(t, d), op(0x21), local(t)];
      if (r(2)) return [...expr(I, d - 1), 0x04, 0x40, ...block(d - 1), ...(r(3) ? [] : leave(d)), ...(r(2) ? [0x05, ...block(d - 1)] : []), 0x0b];
      return [...expr(t, d), op(0x1a)];
    };
    const block = (d) => (d <= 0 ? [] : Array.from({ length: r(3) }, () => statement(d - 1)).flat());
    funcs.push({ params, results, locals: extra, code: [...block(3), ...results.flatMap((t) => expr(t, 2))] });
  }
  return assemble(funcs, { info: note({ walls: word64(r) & ~(1n | 1n << 63n | 1n << 20n) }) });
}
