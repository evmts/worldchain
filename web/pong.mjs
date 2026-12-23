// Browser-facing ESM bindings for Worldchain's deterministic fixed-point 2D physics,
// spatial queries, A* pathfinding, ECS scene deltas, Pong reference game and Platformer example.
// Pure browser-compatible ESM (no Node-only imports). All rules run in Blood WASM via `engine.call`.
import { Reader, cat, u8, u32, blob, same } from './world.mjs';

export const FX_SCALE = 65536;
export const toFx = (px) => Math.round(px * FX_SCALE) | 0;
export const fromFx = (fx) => fx / FX_SCALE;

// Standard input codes (matching `web/world.mjs` directions + built-in AI).
export const PONG_IDLE = 0;
export const PONG_UP = 1;
export const PONG_DOWN = 2;
export const PONG_LEFT = 3;
export const PONG_RIGHT = 4;
export const PONG_AI = 255;
export const DEFAULT_WIN_SCORE = 7;

export const PLAT_IDLE = 0;
export const PLAT_JUMP = 1;
export const PLAT_DOWN = 2;
export const PLAT_LEFT = 3;
export const PLAT_RIGHT = 4;
export const PLAT_JUMP_LEFT = 5;
export const PLAT_JUMP_RIGHT = 6;
export const PLAT_AI = 255;

export const OPS = {
  PONG_INIT: 80,
  PONG_STEP: 81,
  PONG_STEP_MANY: 82,
  PONG_VIEW: 83,
  PONG_UNDO: 84,
  PONG_SCRUB: 85,
  PONG_APPLY_DELTA: 86,
  PHYSICS_STEP: 87,
  PHYSICS_QUERY_AABB: 88,
  PHYSICS_FIND_PATH: 89,
  PHYSICS_LINE_OF_SIGHT: 90,
  PONG_QUERY: 91,
  PONG_CHANGED: 92,
  PONG_ROOTS_VERIFY: 93,
  PLAT_INIT: 94,
  PLAT_STEP: 95,
  PLAT_STEP_MANY: 96,
  PLAT_VIEW: 97,
  PLAT_UNDO: 98,
};

// Pong ECS component/resource type IDs (for `pongQuery` / `pongChanged`).
export const PONG_TYPES = {
  MATCH: 201,
  INPUT: 202,
  TRANSFORM: 210,
  VELOCITY: 211,
  COLLIDER: 212,
  PADDLE: 213,
  BALL: 214,
  GOAL: 215,
};

export const BODY_KIND = { static: 0, kinematic: 1, dynamic: 2, trigger: 3 };
const BODY_KIND_NAMES = ['static', 'kinematic', 'dynamic', 'trigger'];
export const SHAPE_KIND = { box: 0, circle: 1 };
const SHAPE_KIND_NAMES = ['box', 'circle'];
const TRIGGER_PHASES = ['enter', 'stay', 'exit'];
const PONG_PHASES = ['serve', 'playing', 'finished'];

const u16 = (n) => Uint8Array.of(n & 255, (n >> 8) & 255);
const i32 = (n) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setInt32(0, n | 0, true);
  return b;
};
const readI32 = (r) => r.u32() | 0;
const encodeU16List = (xs) => cat(u32(xs.length), ...xs.map(u16));

function encodeInputPairs(inputs) {
  const out = new Uint8Array(inputs.length * 2);
  for (let i = 0; i < inputs.length; i++) {
    const pair = inputs[i];
    out[i * 2] = inputByte(pair[0]);
    out[i * 2 + 1] = inputByte(pair[1]);
  }
  return out;
}

function readPongView(r) {
  const width = r.u32();
  const height = r.u32();
  const paddles = [0, 1].map(() => ({
    x: fromFx(readI32(r)),
    y: fromFx(readI32(r)),
    w: fromFx(readI32(r)),
    h: fromFx(readI32(r)),
  }));
  const ball = {
    x: fromFx(readI32(r)),
    y: fromFx(readI32(r)),
    r: fromFx(readI32(r)),
  };
  const scores = [r.u32(), r.u32()];
  const tick = r.u32();
  const phase = PONG_PHASES[r.u8()] ?? 'unknown';
  const serveTimer = r.u32();
  const rally = r.u32();
  const maxRally = r.u32();
  const winner = r.u8();
  const finished = r.u8() === 1;
  const root = r.take(32);
  return { width, height, paddles, ball, scores, tick, phase, serveTimer, rally, maxRally, winner, finished, root };
}

/**
 * Runs a deterministic Pong match from tick 0 over an array of per-tick `[a, b]` inputs
 * (`0` idle, `1` up, `2` down, `3` left, `4` right, `255` AI) in a single WASM call.
 * Returns `{ width, height, paddles: [{x, y, w, h}, ...], ball: {x, y, r}, scores: [a, b], tick, ... }`
 * with all dimensions in display pixels.
 */
export function pong(engine, inputs = [], options = {}) {
  const { seed = 1, winScore = DEFAULT_WIN_SCORE } = options;
  const pairs = encodeInputPairs(inputs);
  const r = new Reader(engine.call(OPS.PONG_SCRUB, u32(seed), u32(winScore), u32(inputs.length), u32(inputs.length), pairs));
  r.blob();
  const view = readPongView(r);
  if (!r.done) throw new Error('trailing pong response bytes');
  return view;
}

/** Creates a fresh Pong state blob and initial display view. */
export function pongInit(engine, { seed = 1, winScore = DEFAULT_WIN_SCORE } = {}) {
  const r = new Reader(engine.call(OPS.PONG_INIT, u32(seed), u32(winScore)));
  const state = r.blob();
  const view = readPongView(r);
  if (!r.done) throw new Error('trailing pongInit bytes');
  return { state, view };
}

/** Advances a Pong state by one tick, returning `{ state, delta, view }`. */
export function pongStep(engine, state, a = PONG_IDLE, b = PONG_IDLE) {
  const r = new Reader(engine.call(OPS.PONG_STEP, blob(state), u8(inputByte(a)), u8(inputByte(b))));
  const next = r.blob();
  const delta = r.blob();
  const view = readPongView(r);
  if (!r.done) throw new Error('trailing pongStep bytes');
  return { state: next, delta, view };
}

/** Advance through the log in batches bounded by the Blood ABI. */
export function pongStepMany(engine, state, inputs) {
  const pairs = encodeInputPairs(inputs);
  let view;
  const limit = 100_000;
  for (let at = 0; at < inputs.length || at === 0; at += limit) {
    const chunk = pairs.subarray(2 * at, 2 * (at + limit));
    const r = new Reader(engine.call(OPS.PONG_STEP_MANY, blob(state), u32(chunk.length / 2), chunk));
    state = r.blob();
    view = readPongView(r);
    if (!r.done) throw new Error('trailing pongStepMany bytes');
  }
  return { state, view };
}

/** Decodes the display view of a Pong state blob. */
export function pongView(engine, state) {
  const r = new Reader(engine.call(OPS.PONG_VIEW, blob(state)));
  const view = readPongView(r);
  if (!r.done) throw new Error('trailing pongView bytes');
  return view;
}

/** Rewinds a Pong state by one tick using the `delta` emitted by `pongStep`. */
export function pongUndo(engine, state, delta) {
  const r = new Reader(engine.call(OPS.PONG_UNDO, blob(state), blob(delta)));
  const prev = r.blob();
  const view = readPongView(r);
  if (!r.done) throw new Error('trailing pongUndo bytes');
  return { state: prev, view };
}

/** Applies a `SceneDelta` forward onto a Pong state without running physics. */
export function pongApplyDelta(engine, state, delta) {
  const r = new Reader(engine.call(OPS.PONG_APPLY_DELTA, blob(state), blob(delta)));
  const next = r.blob();
  const view = readPongView(r);
  if (!r.done) throw new Error('trailing pongApplyDelta bytes');
  return { state: next, view };
}

/** Deterministically scrubs a Pong input log to `targetTick` (`0 <= targetTick <= inputs.length`). */
export function pongScrub(engine, inputs, targetTick, { seed = 1, winScore = DEFAULT_WIN_SCORE } = {}) {
  const pairs = encodeInputPairs(inputs);
  const r = new Reader(engine.call(OPS.PONG_SCRUB, u32(seed), u32(winScore), u32(targetTick), u32(inputs.length), pairs));
  const state = r.blob();
  const view = readPongView(r);
  if (!r.done) throw new Error('trailing pongScrub bytes');
  return { state, view };
}

/** Runs a typed multi-table ECS query (`required` & `excluded` type IDs) over a Pong state. */
export function pongQuery(engine, state, required = [], excluded = []) {
  const r = new Reader(engine.call(OPS.PONG_QUERY, blob(state), encodeU16List(required), encodeU16List(excluded)));
  const out = r.many((x) => x.u32());
  if (!r.done) throw new Error('trailing pongQuery bytes');
  return out;
}

/** Queries Pong entities whose components in `changedTypes` were modified strictly after `sinceTick`. */
export function pongChanged(engine, state, required = [], changedTypes = [], sinceTick = 0) {
  const r = new Reader(engine.call(OPS.PONG_CHANGED, blob(state), encodeU16List(required), encodeU16List(changedTypes), u32(sinceTick)));
  const out = r.many((x) => x.u32());
  if (!r.done) throw new Error('trailing pongChanged bytes');
  return out;
}

/** Compares the incremental dirty-table root against the full ECS root on a Pong state. */
export function pongVerifyRoots(engine, state) {
  const r = new Reader(engine.call(OPS.PONG_ROOTS_VERIFY, blob(state)));
  const incremental = r.take(32);
  const full = r.take(32);
  const lastRehashed = r.u32();
  if (!r.done) throw new Error('trailing pongVerifyRoots bytes');
  return { incremental, full, lastRehashed, equal: same(incremental, full) };
}

/**
 * Stateful browser-side Pong session supporting O(1) incremental ticks, bot practice,
 * deterministic replay export/import, single-tick delta undo and fast timeline scrubbing.
 */
export class PongSession {
  constructor(engine, { seed = 1, winScore = DEFAULT_WIN_SCORE, checkpointEvery = 32 } = {}) {
    this.engine = engine;
    this.seed = seed;
    this.winScore = winScore;
    this.checkpointEvery = Math.max(1, checkpointEvery);
    this.reset(seed, winScore);
  }

  reset(seed = this.seed, winScore = this.winScore) {
    replayWord(seed);
    replayWord(winScore);
    const { state, view } = pongInit(this.engine, { seed, winScore });
    this.seed = seed;
    this.winScore = winScore;
    this.state = state;
    this.view = view;
    this.cursor = 0;
    this.inputs = [];
    this.deltas = [];
    this.checkpoints = new Map([[0, state]]);
    return view;
  }

  get historyLength() { return this.inputs.length; }

  // Only a successfully executed event can replace a future branch.
  #truncateFuture() {
    if (this.cursor < this.inputs.length) {
      this.inputs.length = this.cursor;
      this.deltas.length = this.cursor;
      for (const k of [...this.checkpoints.keys()]) if (k > this.cursor) this.checkpoints.delete(k);
    }
  }

  /** Steps one tick incrementally. If scrubbed into the past, truncates the discarded future branch. */
  step(a = PONG_IDLE, b = PONG_IDLE) {
    const { state, delta, view } = pongStep(this.engine, this.state, a, b);
    this.#truncateFuture();
    this.inputs.push([a, b]);
    this.deltas.push(delta);
    this.cursor++;
    this.state = state;
    this.view = view;
    if (this.cursor % this.checkpointEvery === 0) this.checkpoints.set(this.cursor, state);
    return view;
  }

  /** Freeze the input sequence before truncating a branch, even if passed this.inputs. */
  stepMany(pairs) {
    if (!pairs.length) return this.view;
    const events = Array.from(pairs, ([a, b]) => [a, b]);
    const { state, view } = pongStepMany(this.engine, this.state, events);
    this.#truncateFuture();
    for (const event of events) {
      this.inputs.push(event);
      this.deltas.push(null);
    }
    this.cursor += events.length;
    this.state = state;
    this.view = view;
    this.checkpoints.set(this.cursor, state);
    return view;
  }

  /** Rewinds one tick using the recorded `SceneDelta` when available, else scrubs to `cursor - 1`. */
  undo() {
    if (this.cursor === 0) return this.view;
    const delta = this.deltas[this.cursor - 1];
    if (delta) {
      const { state, view } = pongUndo(this.engine, this.state, delta);
      this.state = state;
      this.view = view;
      this.cursor--;
      return view;
    }
    return this.scrub(this.cursor - 1);
  }

  /** Deterministically seeks to any tick `0 <= targetTick <= historyLength` without discarding history. */
  scrub(targetTick) {
    if (!Number.isInteger(targetTick) || targetTick < 0 || targetTick > this.inputs.length) {
      throw new RangeError(`targetTick ${targetTick} out of range 0..${this.inputs.length}`);
    }
    if (targetTick === this.cursor) return this.view;
    // Fast short backward scrub via reversible deltas.
    if (targetTick < this.cursor && this.cursor - targetTick <= 8) {
      let ok = true;
      for (let t = targetTick; t < this.cursor; t++) if (!this.deltas[t]) { ok = false; break; }
      if (ok) {
        while (this.cursor > targetTick) this.undo();
        return this.view;
      }
    }
    // Otherwise jump to nearest checkpoint <= targetTick (or current cursor if advancing) and batch forward.
    let baseTick = 0;
    let baseState = this.checkpoints.get(0);
    if (targetTick > this.cursor) {
      baseTick = this.cursor;
      baseState = this.state;
    }
    for (const [ck, st] of this.checkpoints) {
      if (ck <= targetTick && ck >= baseTick) { baseTick = ck; baseState = st; }
    }
    if (baseTick === targetTick) {
      this.state = baseState;
      this.view = pongView(this.engine, baseState);
      this.cursor = targetTick;
      return this.view;
    }
    const slice = this.inputs.slice(baseTick, targetTick);
    const { state, view } = pongStepMany(this.engine, baseState, slice);
    this.state = state;
    this.view = view;
    this.cursor = targetTick;
    return view;
  }

  exportReplay() {
    return { seed: this.seed, winScore: this.winScore, inputs: this.inputs.map(([a, b]) => [a, b]) };
  }

  static fromReplay(engine, { seed = 1, winScore = DEFAULT_WIN_SCORE, inputs = [] }) {
    const s = new PongSession(engine, { seed, winScore });
    if (inputs.length) s.stepMany(inputs);
    return s;
  }
}

// ---------------------------------------------------------------------------
// Standalone 2D Physics & A* Pathfinding bindings (ops 87..90)
// ---------------------------------------------------------------------------

/** Encodes a JS physics world description (display pixels by default) into canonical WASM bytes. */
export function encodePhysicsWorld({
  gravity = { x: 0, y: 0 },
  originX = 0,
  originY = 0,
  cellSize = 64,
  cols = 16,
  rows = 12,
  bodies = [],
  activeTriggers = [],
  rawFx = false,
} = {}) {
  const fx = (v) => (rawFx ? v | 0 : toFx(v));
  const sorted = [...bodies].sort((a, b) => a.entity - b.entity);
  const bodyBytes = sorted.map((b) => {
    const kind = typeof b.kind === 'string' ? BODY_KIND[b.kind] : b.kind;
    const shape = typeof b.shape === 'string' ? SHAPE_KIND[b.shape] : b.shape;
    const hx = b.shape === 'circle' || shape === 1 ? (b.r ?? b.hx) : b.hx;
    const hy = b.shape === 'circle' || shape === 1 ? (b.r ?? b.hy ?? hx) : b.hy;
    return cat(
      u32(b.entity),
      u8(kind),
      u8(shape),
      i32(fx(b.x ?? b.pos?.x ?? 0)),
      i32(fx(b.y ?? b.pos?.y ?? 0)),
      i32(fx(b.vx ?? b.vel?.x ?? 0)),
      i32(fx(b.vy ?? b.vel?.y ?? 0)),
      i32(fx(hx)),
      i32(fx(hy)),
      i32(fx(b.restitution ?? (rawFx ? FX_SCALE : 1))),
      i32(fx(b.friction ?? 0)),
      u16(b.layer ?? 1),
      u16(b.mask ?? 0xffff),
      i32(fx(b.gravityScale ?? 0)),
      u8(b.grounded ? 1 : 0),
    );
  });
  const sortedTrigs = [...activeTriggers].sort((p, q) => (p[0] - q[0]) || (p[1] - q[1]));
  return cat(
    i32(fx(gravity.x)),
    i32(fx(gravity.y)),
    i32(fx(originX)),
    i32(fx(originY)),
    i32(fx(cellSize)),
    u32(cols),
    u32(rows),
    u32(sorted.length),
    ...bodyBytes,
    u32(sortedTrigs.length),
    ...sortedTrigs.map(([a, b]) => cat(u32(a), u32(b))),
  );
}

/** Decodes canonical WASM physics world bytes into display-pixel JS objects. */
export function decodePhysicsWorld(bytes) {
  const r = new Reader(bytes);
  const gravity = { x: fromFx(readI32(r)), y: fromFx(readI32(r)) };
  const originX = fromFx(readI32(r));
  const originY = fromFx(readI32(r));
  const cellSize = fromFx(readI32(r));
  const cols = r.u32();
  const rows = r.u32();
  const bodies = r.many((x) => {
    const entity = x.u32();
    const kind = BODY_KIND_NAMES[x.u8()];
    const shape = SHAPE_KIND_NAMES[x.u8()];
    const xPos = fromFx(readI32(x));
    const yPos = fromFx(readI32(x));
    const vx = fromFx(readI32(x));
    const vy = fromFx(readI32(x));
    const hx = fromFx(readI32(x));
    const hy = fromFx(readI32(x));
    const restitution = fromFx(readI32(x));
    const friction = fromFx(readI32(x));
    const layer = x.u16();
    const mask = x.u16();
    const gravityScale = fromFx(readI32(x));
    const grounded = x.u8() === 1;
    return { entity, kind, shape, x: xPos, y: yPos, vx, vy, hx, hy, restitution, friction, layer, mask, gravityScale, grounded };
  });
  const activeTriggers = r.many((x) => [x.u32(), x.u32()]);
  if (!r.done) throw new Error('trailing physics world bytes');
  return { gravity, originX, originY, cellSize, cols, rows, bodies, activeTriggers };
}

/** Steps a standalone `PhysicsWorld` blob by `dt` (1.0 = one full tick) with `substeps`. */
export function physicsStep(engine, worldBytes, dt = 1, substeps = 1) {
  const r = new Reader(engine.call(OPS.PHYSICS_STEP, blob(worldBytes), i32(toFx(dt)), u32(substeps)));
  const world = r.blob();
  const contacts = r.many((x) => ({
    a: x.u32(),
    b: x.u32(),
    nx: fromFx(readI32(x)),
    ny: fromFx(readI32(x)),
    depth: fromFx(readI32(x)),
    isTrigger: x.u8() === 1,
  }));
  const triggers = r.many((x) => ({
    a: x.u32(),
    b: x.u32(),
    phase: TRIGGER_PHASES[x.u8()],
  }));
  if (!r.done) throw new Error('trailing physicsStep bytes');
  return { world, contacts, triggers };
}

/** Broad-phase `SpatialGrid` AABB query returning ascending entity IDs. */
export function physicsQueryAabb(engine, worldBytes, minX, minY, maxX, maxY) {
  const r = new Reader(engine.call(OPS.PHYSICS_QUERY_AABB, blob(worldBytes), i32(toFx(minX)), i32(toFx(minY)), i32(toFx(maxX)), i32(toFx(maxY))));
  const out = r.many((x) => x.u32());
  if (!r.done) throw new Error('trailing physicsQueryAabb bytes');
  return out;
}

/** Deterministic 4-way A* shortest path on a grid (`cells`: `Uint8Array` or number array, 0=open). */
export function findPath(engine, { width, height, cells }, start, goal) {
  const buf = cells instanceof Uint8Array ? cells : Uint8Array.from(cells);
  const r = new Reader(engine.call(OPS.PHYSICS_FIND_PATH, u32(width), u32(height), blob(buf), u32(start.x), u32(start.y), u32(goal.x), u32(goal.y)));
  const out = r.many((x) => ({ x: x.u32(), y: x.u32() }));
  if (!r.done) throw new Error('trailing findPath bytes');
  return out;
}

/** Deterministic integer Bresenham line-of-sight query on a grid. */
export function lineOfSight(engine, { width, height, cells }, a, b) {
  const buf = cells instanceof Uint8Array ? cells : Uint8Array.from(cells);
  const out = engine.call(OPS.PHYSICS_LINE_OF_SIGHT, u32(width), u32(height), blob(buf), u32(a.x), u32(a.y), u32(b.x), u32(b.y));
  return out[0] === 1;
}

// ---------------------------------------------------------------------------
// Deterministic Platformer Reference Example bindings (ops 94..98)
// ---------------------------------------------------------------------------

function readRect(r) {
  return { x: fromFx(readI32(r)), y: fromFx(readI32(r)), w: fromFx(readI32(r)), h: fromFx(readI32(r)) };
}

function readPlatformerView(r) {
  const width = r.u32();
  const height = r.u32();
  const rect = readRect(r);
  const vx = fromFx(readI32(r));
  const vy = fromFx(readI32(r));
  const grounded = r.u8() === 1;
  const player = { ...rect, vx, vy, grounded };
  const drone = readRect(r);
  const platforms = r.many(readRect);
  const coins = r.many(readRect);
  const hazards = r.many(readRect);
  const goals = r.many(readRect);
  const score = r.u32();
  const totalCoins = r.u32();
  const deaths = r.u32();
  const tick = r.u32();
  const finished = r.u8() === 1;
  const won = r.u8() === 1;
  const root = r.take(32);
  return { width, height, player, drone, platforms, coins, hazards, goals, score, totalCoins, deaths, tick, finished, won, root };
}

/** Runs the deterministic platformer example over an array of per-tick input bytes in one WASM call. */
export function platformer(engine, inputs = [], { seed = 1 } = {}) {
  const r0 = new Reader(engine.call(OPS.PLAT_INIT, u32(seed)));
  let state = r0.blob();
  let view = readPlatformerView(r0);
  if (inputs.length) {
    const buf = inputs instanceof Uint8Array ? inputs : Uint8Array.from(inputs);
    const r = new Reader(engine.call(OPS.PLAT_STEP_MANY, blob(state), u32(buf.length), buf));
    state = r.blob();
    view = readPlatformerView(r);
    if (!r.done) throw new Error('trailing platformer bytes');
  }
  return view;
}

export class PlatformerSession {
  #actions = new Actions();
  exportReplay() { return { seed: this.seed, inputs: [...this.#actions.bytes()] }; }
  static fromReplay(engine, { seed, inputs }) {
    replayWord(seed);
    const game = new PlatformerSession(engine, { seed });
    for (const input of inputs) game.step(inputByte(input));
    return game;
  }
  constructor(engine, { seed = 1 } = {}) {
    this.engine = engine;
    this.seed = seed;
    this.reset(seed);
  }

  reset(seed = this.seed) {
    replayWord(seed);
    const r = new Reader(engineCallInitPlat(this.engine, seed));
    this.seed = seed;
    this.state = r.blob();
    this.view = readPlatformerView(r);
    this.#actions.length = 0;
    this.deltas = [];
    return this.view;
  }

  step(input = PLAT_IDLE) {
    const {state,delta,view}=platformerStep(this.engine,this.state,inputByte(input));
    this.#actions.append(input);
    this.state=state;
    this.deltas.push(delta);
    this.view=view;
    return this.view;
  }

  undo() {
    if (!this.deltas.length) return this.view;
    const delta = this.deltas.at(-1);
    const r = new Reader(this.engine.call(OPS.PLAT_UNDO, blob(this.state), blob(delta)));
    this.state = r.blob();
    this.view = readPlatformerView(r);
    this.deltas.pop();
    this.#actions.length--;
    return this.view;
  }
}

function engineCallInitPlat(engine, seed) {
  return engine.call(OPS.PLAT_INIT, u32(seed));
}

/** Incremental platformer binding. A renderer can discard the delta after drawing. */
export function platformerStep(engine,state,action) {
  const r=new Reader(engine.call(OPS.PLAT_STEP,blob(state),u8(action)));
  return {state:r.blob(),delta:r.blob(),view:readPlatformerView(r)};
}

/** Packed actions survive eviction of the much larger render views. */
class Actions {
  #data = new Uint8Array(256);
  length = 0;
  append(value) {
    if (this.length === this.#data.length) {
      const next = new Uint8Array(this.length * 2);
      next.set(this.#data);
      this.#data = next;
    }
    this.#data[this.length++] = value;
  }
  bytes(from = 0, to = this.length) { return this.#data.slice(from, to); }
}

function replayWord(value) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new RangeError('Expected unsigned 32-bit replay setting');
}

function inputByte(action) {
  if (!Number.isInteger(action) || action < 0 || action > 255) throw new RangeError('Expected an input byte');
  return action;
}

// Retain one checkpoint per 32 ticks in the seek window, plus the one right before it.
// Scrubbing re-executes at most 31 inputs without moving the live clock.
const STRIDE = 32;
export class Practice {
  #actions = new Actions();
  #checkpoints = new Map();
  #lastSeek;
  constructor(engine, steps = false, capacity = 3600, seed = 1) {
    if (!Number.isInteger(capacity) || capacity < 2 || capacity > 18000) throw RangeError('Invalid replay capacity');
    if (typeof steps !== 'boolean') throw new RangeError('Invalid practice game');
    replayWord(seed);
    this.capacity = capacity;
    this.engine = engine;
    this.seed = seed;
    this.steps = steps;
    const start = steps ? new PlatformerSession(engine, { seed }) : pongInit(engine, { seed });
    this.state = start.state;
    this.view = start.view;
    this.#checkpoints.set(0, start.state);
  }

  get first() { return Math.max(0, this.view.tick + 1 - this.capacity); }

  step(action = 0) {
    if (this.view.finished) return this.view;
    inputByte(action);
    const result = this.steps ? platformerStep(this.engine, this.state, action)
      : pongStep(this.engine, this.state, action, PONG_AI);
    this.#actions.append(action);
    this.state = result.state;
    this.view = result.view;
    if (this.view.tick % STRIDE === 0) this.#checkpoints.set(this.view.tick, result.state);
    if (this.first && this.first % STRIDE === 0) this.#checkpoints.delete(this.first - STRIDE);
    return this.view;
  }

  at(tick) {
    if (!Number.isInteger(tick) || tick < this.first || tick > this.view.tick) throw RangeError('Frame outside replay window');
    if (tick === this.#lastSeek?.tick) return this.#lastSeek;
    const base = tick - tick % STRIDE;
    const state = this.#checkpoints.get(base);
    const actions = this.#actions.bytes(base, tick);
    if (this.steps) {
      const r = new Reader(this.engine.call(OPS.PLAT_STEP_MANY, blob(state), u32(actions.length), actions));
      r.blob();
      this.#lastSeek = readPlatformerView(r);
    } else {
      const pairs = Array.from(actions, action => [action, PONG_AI]);
      this.#lastSeek = pongStepMany(this.engine, state, pairs).view;
    }
    return this.#lastSeek;
  }

  exportReplay() { return { steps: this.steps, seed: this.seed, inputs: [...this.#actions.bytes()] }; }

  static fromReplay(engine, { steps, seed, inputs }, capacity) {
    replayWord(seed);
    if (!Array.isArray(inputs) && !(inputs instanceof Uint8Array)) throw new TypeError('Invalid input stream');
    const sim = new Practice(engine, steps, capacity, seed);
    for (const input of inputs) {
      if (sim.view.finished) throw RangeError('Event after game over');
      sim.step(inputByte(input));
    }
    return sim;
  }
}
