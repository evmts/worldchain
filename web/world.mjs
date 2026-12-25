// Bindings for world.wasm, shared by the validators, the hub, the browser and the tests.
// This file moves bytes and decodes them for display. It makes no protocol decision.

const text = new TextEncoder();
const untext = new TextDecoder();

export const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export const unhex = (s) => Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));
export const b64 = (b) => {
  let s = '';
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return btoa(s);
};
export const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

export const u8 = (n) => Uint8Array.of(n);
export const u32 = (n) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
};
export const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
export const blob = (b) => cat(u32(b.length), b);
export const list = (xs) => cat(u32(xs.length), ...xs);

export class Reader {
  constructor(b) { this.b = b; this.v = new DataView(b.buffer, b.byteOffset, b.byteLength); this.at = 0; }
  u8() { return this.v.getUint8(this.at++); }
  u16() { this.at += 2; return this.v.getUint16(this.at - 2, true); }
  u32() { this.at += 4; return this.v.getUint32(this.at - 4, true); }
  take(n) {
    if (this.at + n > this.b.length) throw new RangeError('short read');
    this.at += n;
    return this.b.slice(this.at - n, this.at);
  }
  blob() { return this.take(this.u32()); }
  many(f) { return Array.from({ length: this.u32() }, () => f(this)); }
  get done() { return this.at === this.b.length; }
}

/** The module refused a request. `why` is the name of a `world.codec.Why` variant, or `Trap`. */
export class Refused extends Error {
  constructor(why) { super(why); this.name = 'Refused'; this.why = why; }
}

export const STAY = 0, UP = 1, DOWN = 2, LEFT = 3, RIGHT = 4;
export const Tx = { JOIN: 1, WALK: 2, PUBLISH: 3, BOND: 4, OPEN: 5, SETTLE: 6, FAULT: 7, AUTHORIZE: 16, REVOKE: 17 };
/** Added to a transaction's kind when an access key signed it. */
export const DELEGATED = 128;
/** What an access key may do. Matches the constants in `world.wallet`. */
export const Scope = { WALK: 1, AVATAR: 2, MAP: 4, BOND: 8, PLAY: 16 };
export const Msg = { PROPOSAL: 1, VOTE: 2, CERTIFIED: 3, STATUS: 4, TX: 5, CERTIFICATE: 6 };
/** What a vote or certificate says about its view. */
export const Vote = { NOTARIZE: 0, NULLIFY: 1, FINALIZE: 2 };
export const OBSERVER = 255;
/** Bytes including both blob lengths. Matches world.consensus.MAX_CHECKPOINT. */
export const MAX_CHECKPOINT = 4 * 1024 * 1024;
/** Ticks an action may wait after the head it was signed over. Matches `world.channel.LAG`. */
export const LAG = 7;
export const NO_SEED = new Uint8Array(32);
export const LIVE = 0, SETTLED = 1, FAULTED = 2;

const PLACEMENTS = ['shared', 'committed', 'channel', 'local'];
const KINDS = ['component', 'resource', 'content', 'lease'];

export class Engine {
  /** @param {WebAssembly.Module} module Check its SHA-256 against genesis first; see `load`. */
  constructor(module) {
    this.module = module;
    const r = new Reader(this.call(1));
    this.types = r.many((r) => ({ id: r.u16(), name: untext.decode(r.blob()), kind: KINDS[r.u8()], placement: PLACEMENTS[r.u8()], size: r.u32() }));
    const systems = (r) => ({ id: r.u16(), name: untext.decode(r.blob()), spawns: r.u8() === 1, writes: r.many((r) => r.u16()) });
    this.systems = { chain: r.many(systems), match: r.many(systems) };
  }

  /** Compiles the module only if its digest is the one the genesis file pins. */
  static async load(wasm, genesis) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', wasm));
    if (!same(digest, parseGenesis(genesis).artifact)) throw new Error('world.wasm does not match genesis');
    return new Engine(await WebAssembly.compile(wasm));
  }

  /** Runs one call in a fresh instance, so no state outlives it and a trap harms nothing. */
  call(op, ...parts) {
    const input = cat(...parts);
    // An answer that does not fit costs a second full run. The long ones are a node, and its view
    // of three worlds. The node they read already holds at least one.
    for (let size = Math.min(Math.max(65536, 4 * input.length), 1 << 20); ;) {
      const x = new WebAssembly.Instance(this.module, {}).exports;
      const src = x.blood_alloc(input.length || 1, 16) >>> 0;
      const dst = x.blood_alloc(size, 16) >>> 0;
      if (!src || !dst) throw new Refused('OutOfMemory');
      new Uint8Array(x.memory.buffer).set(input, src);
      let n;
      try {
        n = x.wc_call(op, src, input.length, dst, size) >>> 0;
      } catch (e) {
        if (e instanceof WebAssembly.RuntimeError) throw new Refused('Trap');
        throw e;
      }
      if (n > size) { size = n; continue; }
      const out = new Uint8Array(x.memory.buffer).slice(dst, dst + n);
      if (out[0] !== 0) throw new Refused(untext.decode(out.subarray(1)));
      return out.subarray(1);
    }
  }

  public(seed) { return this.call(2, seed); }
  nodeNew(genesis, me = OBSERVER) { return this.call(3, u8(me), blob(genesis)); }

  /** Fresh observers only. Pin genesis and use Engine.load first. A quorum attests the skipped prefix. */
  nodeFromCheckpoint(genesis, checkpoint, me = OBSERVER) {
    if (me !== OBSERVER) throw new Refused('Forbidden');
    if (checkpoint.length > MAX_CHECKPOINT) throw new Refused('TooLong');
    return this.call(37, blob(genesis), blob(checkpoint));
  }

  nodeStep(node, now, msg = new Uint8Array(), seed = NO_SEED) {
    const r = new Reader(this.call(4, seed, u32(now), blob(node), blob(msg)));
    return { node: r.blob(), actions: r.many(readAction) };
  }

  nodeView(node) {
    const r = new Reader(this.call(5, blob(node)));
    const chain = r.take(32), view = r.u32();
    return {
      chain, view, epoch: view, height: r.u32(), hash: r.take(32), tipHeight: r.u32(), tipHash: r.take(32), pool: r.u32(), pendingViews: r.u32(), roundCapacity: r.u32(), treeSize: r.u32(),
      final: r.blob(), tip: r.blob(), predicted: r.blob(),
    };
  }

  signTx(seed, chain, kind, nonce, body) { return this.call(6, seed, chain, u8(kind), u32(nonce), blob(body)); }
  witnessTx(kind, body) { return this.call(7, u8(kind), blob(body)); }
  blockEvents(parentWorld, block) {
    return new Reader(this.call(8, blob(parentWorld), blob(block))).many((r) => ({
      system: r.u16(), type: r.u16(), entity: r.u32(), data: r.u8() ? r.blob() : null,
    }));
  }

  pair(chain, world, hub, map, waiting) { return this.call(9, chain, blob(world), u32(hub), u32(map), list(waiting.map(u32))); }
  openSign(seed, chain, world, opening, map) { return this.call(10, seed, chain, blob(world), blob(opening), blob(map)); }
  openId(opening) { return this.call(11, blob(opening)); }
  sessionNew(world, lease, opening, map) { return this.call(12, blob(world), u32(lease), blob(opening), blob(map)); }
  sessionOffer(session, seat, base, action, sig) { return this.call(13, blob(session), u8(seat), u32(base), u8(action), sig); }
  sessionTick(seed, session) {
    const r = new Reader(this.call(14, seed, blob(session)));
    return { session: r.blob(), tick: r.blob() };
  }
  sessionCommit(session, tick) { return this.call(15, blob(session), blob(tick)); }
  sessionAct(seed, session, seat, action) { return this.call(16, seed, blob(session), u8(seat), u8(action)); }
  /** The match world after the confirmed ticks, then after any `predicted` pairs of actions. */
  sessionView(session, predicted = []) {
    const r = new Reader(this.call(17, blob(session), list(predicted.map((p) => Uint8Array.from(p)))));
    return { tick: r.u32(), finished: r.u8() === 1, root: r.take(32), ...this.match(r.blob()) };
  }
  sessionSettle(session) { return this.call(18, blob(session)); }
  sessionAccuse(session, tick) { return this.call(19, blob(session), blob(tick)); }
  sessionCompare(session, settlement) { return this.call(20, blob(session), blob(settlement)); }
  /** Throws `BadContent` unless `bytes` match the length and digest in a content row. */
  checkContent(row, bytes) { this.call(21, blob(row), blob(bytes)); }
  contentDigest(bytes) { return this.call(22, blob(bytes)); }
  roots(world) {
    const r = new Reader(this.call(23, blob(world)));
    const names = ['entities', 'components', 'resources', 'content', 'leases', 'systems', 'placement', 'state'];
    return Object.fromEntries(names.map((n) => [n, r.take(32)]));
  }

  /** The nonce and digest of each transaction in `steps`, `[{ kind, body }]`, for a root key to sign. */
  rootPlan(chain, world, key, steps) {
    const r = new Reader(this.call(60, chain, blob(world), key, list(steps.map((s) => cat(u8(s.kind), blob(s.body))))));
    return steps.map(() => ({ nonce: r.u32(), digest: r.take(32) }));
  }
  sealTx(tag, key, nonce, body, sig) { return this.call(61, u8(tag), key, u32(nonce), blob(body), sig); }
  /** What a new access key signs to show that it agrees to join `root`'s account. */
  enrollDigest(chain, root, key) { return this.call(62, chain, root, key); }
  authorizeBody(world, key, { scopes, blocks, credits, actions }, proof) {
    return this.call(63, blob(world), key, u32(scopes), u32(blocks), u32(credits), u32(actions), proof);
  }
  /** The nonce and digest of one transaction for an access key to sign. Throws if a limit forbids it. */
  accessPlan(chain, world, key, kind, body) {
    const r = new Reader(this.call(64, chain, blob(world), key, u8(kind), blob(body)));
    return { nonce: r.u32(), digest: r.take(32) };
  }
  /** Checks an opening as `openSign` does, for a root or access key kept elsewhere. */
  openPlan(chain, world, opening, map, key) {
    const r = new Reader(this.call(65, chain, blob(world), blob(opening), blob(map), key));
    return { seat: r.u8(), serial: r.u32(), digest: r.take(32) };
  }
  /** Throws unless `sig` takes `seat` in an opening. `serial` names an access key's grant, 0 the root. */
  openVerify(world, opening, seat, serial, sig) { this.call(66, blob(world), blob(opening), u8(seat), u32(serial), sig); }
  /** The opening transaction. `sigs` are by seat 0, seat 1 and the hub. */
  openTx(opening, serials, sigs) { return this.call(67, blob(opening), ...serials.map(u32), ...sigs); }
  actPlan(session, key, seat, action) { return this.call(68, blob(session), key, u8(seat), u8(action)); }

  /** Throws `BadSignature` unless `sig` is `key`'s signature over `digest`. */
  verify(key, digest, sig) { this.call(24, key, digest, sig); }

  /** Decodes an encoded world into `Map`s of rows keyed by type name. */
  tables(bytes, realm = 'chain') {
    const admitted = this.types.filter((t) => (realm === 'chain' ? t.placement === 'shared' || t.placement === 'committed' : t.placement === 'channel'));
    const r = new Reader(bytes);
    const next = r.u32();
    const live = r.many((r) => r.u32());
    const tables = {};
    for (const t of admitted) {
      if (r.u16() !== t.id) throw new Error('unexpected table');
      tables[t.name] = new Map(r.many((r) => [r.u32(), r.take(t.size)]));
    }
    if (!r.done) throw new Error('trailing bytes');
    return { next, live, tables };
  }

  /** Chain state shaped for display. */
  lobby(bytes) {
    const { tables: t } = this.tables(bytes);
    const words = (d) => Array.from({ length: d.length / 4 }, (_, i) => new Reader(d.subarray(i * 4)).u32());
    const at = (name, e) => (t[name].has(e) ? words(t[name].get(e)) : null);
    const players = [...t.identity].map(([entity, id]) => {
      const [x, y] = at('position', entity);
      const [points, wins, games] = at('score', entity);
      const record = at('record', entity);
      return {
        entity, key: id.slice(0, 32), name: untext.decode(id.subarray(32)).replace(/\0+$/, ''), x, y, points, wins, games,
        nonce: at('nonce', entity)[0], wallet: at('wallet', entity)[0], lease: at('seat', entity)?.[0] ?? null, avatar: t.avatar.get(entity) ?? null,
        hub: record && { bond: at('bond', entity)[0], settled: record[0], expired: record[1], faults: record[2] },
      };
    });
    const leases = [...t.lease].map(([entity, d]) => {
      const [hub, s0, s1, map, deadline, status] = words(d.subarray(32));
      return { entity, id: d.slice(0, 32), hub, seats: [s0, s1], map, deadline, status };
    });
    const grants = [...t.access.values()].map((d) => {
      const [account, serial, scopes, expires, nonce, credits, actions] = words(d.subarray(32));
      return { key: d.slice(0, 32), account, serial, scopes, expires, nonce, credits, actions };
    });
    return { height: at('clock', 0)[0], supply: at('supply', 0)[0], players, leases, grants, maps: [...t.map].map(([entity, row]) => ({ entity, row })) };
  }

  /** Match state shaped for display. */
  match(bytes) {
    const { tables: t } = this.tables(bytes, 'match');
    const words = (d) => Array.from({ length: d.length / 4 }, (_, i) => new Reader(d.subarray(i * 4)).u32());
    return {
      tiles: t.tiles.get(0),
      pawns: [1, 2].map((e) => ({ x: words(t.pawn.get(e))[0], y: words(t.pawn.get(e))[1], gems: words(t.purse.get(e))[0] })),
      gems: [...t.gem.values()].map((d) => ({ x: words(d)[0], y: words(d)[1] })),
    };
  }
}

function readAction(r) {
  switch (r.u8()) {
    case 1: return { kind: 'broadcast', bytes: r.blob() };
    case 2: return { kind: 'reply', bytes: r.blob() };
    case 3: return { kind: 'replay', from: r.u32(), to: r.u32() };
    case 4: return { kind: 'final', height: r.u32(), cert: r.blob() };
    case 5: return { kind: 'notarized', cert: r.blob() };
    case 6: return { kind: 'persist' };
    default: throw new Error('unknown action');
  }
}

export const txMessage = (tx) => cat(u8(Msg.TX), blob(tx));

/** Ticks count from a fixed instant. Clocks set the pace of blocks, never their validity. */
export const epochNow = (epochMs) => Math.floor((Date.now() - Date.UTC(2026, 0, 1)) / epochMs);

const HEADER = 137;

/** Splits a block or a certified message for display and evidence scans. */
export function parseBlock(bytes) {
  const r = new Reader(bytes);
  const block = { chain: r.take(32), height: r.u32(), epoch: r.u32(), parent: r.take(32), proposer: r.u8(), state: r.take(32), events: r.take(32) };
  block.header = bytes.slice(0, HEADER);
  block.txs = r.many((r) => {
    const tx = new Reader(r.blob());
    return { bytes: tx.b, kind: tx.u8(), key: tx.take(32), nonce: tx.u32(), body: tx.blob(), sig: tx.take(64) };
  });
  block.bytes = bytes.slice(0, r.at);
  block.rest = r;
  return block;
}

/** `kind` is the `Vote` that its votes cast. `epoch` is the block's view. */
export function parseCertified(msg) {
  if (msg[0] !== Msg.CERTIFIED) throw new Error('not a certified block');
  const block = parseBlock(msg.subarray(1));
  block.parentView = block.rest.u32();
  block.kind = block.rest.u8();
  block.votes = block.rest.many((r) => ({ voter: r.u8(), sig: r.take(64) }));
  return block;
}

export function parseOpening(bytes) {
  const r = new Reader(bytes);
  return {
    chain: r.take(32), hub: r.u32(), seats: [r.u32(), r.u32()], games: [r.u32(), r.u32()],
    map: r.u32(), mapDigest: r.take(32), validUntil: r.u32(),
  };
}

export function parseGenesis(bytes) {
  const r = new Reader(bytes);
  return {
    name: untext.decode(r.blob()), artifact: r.take(32), registry: r.take(32), consensus: r.u32(), epochMs: r.u32(),
    validators: r.many((r) => r.take(32)),
    grants: r.many((r) => ({ key: r.take(32), name: untext.decode(r.take(16)).replace(/\0+$/, ''), credits: r.u32() })),
  };
}

export const name16 = (s) => {
  const b = text.encode(s);
  if (b.length === 0 || b.length > 16) throw new RangeError('a name has 1 to 16 characters');
  return cat(b, new Uint8Array(16 - b.length));
};

/** Matches `world.consensus.VERSION`. A chain written by another version cannot be continued. */
export const CONSENSUS = 3;

export const makeGenesis = ({ name, artifact, registry, consensus = CONSENSUS, epochMs, validators, grants }) =>
  cat(blob(text.encode(name)), artifact, registry, u32(consensus), u32(epochMs), list(validators), list(grants.map((g) => cat(g.key, name16(g.name), u32(g.credits)))));

export const publishBody = (engine, kind, bytes) => cat(u8(kind), u32(bytes.length), engine.contentDigest(bytes));

/** Length-prefixed messages, for HTTP bodies that carry several. */
export const frames = (msgs) => cat(...msgs.map(blob));
export function unframes(bytes, limit = Infinity) {
  const r = new Reader(bytes);
  const out = [];
  while (!r.done) {
    if (out.length >= limit) throw new Refused('TooLong');
    out.push(r.blob());
  }
  return out;
}
