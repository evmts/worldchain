// Rooms: persistent games for two to eight members, for browsers and Node. The protocol runs in
// world.wasm; this file orders calls, saves before it sends, and decodes state for display.
// See docs/rooms.md.
import { DELEGATED, Reader, Refused, blob, cat, hex, list, same, u8, u32 } from './world.mjs';

const { subtle } = globalThis.crypto;
const NONE = new Uint8Array();
const ZERO = new Uint8Array(32);
const EARLY = 32; // messages kept while an earlier one is missing

export const RoomTx = { TERMS: 32, CHECK: 33, TERMS_BY_ACCESS_KEY: 32 | DELEGATED };
export const RoomMsg = { INPUT: 1, STEP: 2, ACK: 3, PROOF: 4 };
export const ROOM_LIVE = 0, ROOM_CLOSED = 1;
/** Blocks. The longest term a room may ask for. Matches `world.rooms.MAX_TERM`. */
export const MAX_TERM = 7200;
/** Bytes. Past this, a client's log is folded into a new anchor at the next agreed state. */
export const MAX_LOG = 32768;

/** Signs with a development seed. Never use one that guards anything. */
export async function seedSigner(seed) {
  const pkcs8 = cat(Uint8Array.from([0x30, 0x2e, 2, 1, 0, 0x30, 5, 6, 3, 0x2b, 0x65, 0x70, 4, 0x22, 4, 0x20]), seed);
  const secret = await subtle.importKey('pkcs8', pkcs8, 'Ed25519', true, ['sign']);
  const { x } = await subtle.exportKey('jwk', secret);
  const key = Uint8Array.from(atob(x.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  return keySigner(key, secret);
}

/** Signs with a `CryptoKey`, which can stay unextractable. */
export const keySigner = (key, secret) => ({ key, sign: async (digest) => new Uint8Array(await subtle.sign('Ed25519', secret, digest)) });

/**
 * Signs with the access key a `Wallet` keeps in `store`. The grant needs the play scope. A room
 * pins this key, so keep the signer: logging in again replaces the wallet's copy.
 */
export async function walletSigner(store, now = Date.now) {
  const access = await store.get('access');
  if (!access) throw new Refused('NoGrant');
  const signer = keySigner(access.key, access.secret);
  return { key: access.key, async sign(digest, terms = false) {
    const active = await store.get('access');
    if (!active?.generation || !access.generation || !same(active.generation, access.generation)) throw new Refused('Locked');
    if (terms && (now() >= access.until || !same(active.key, access.key))) throw new Refused('Expired');
    return signer.sign(digest);
  } };
}

function readRoom(entity, d) {
  const r = new Reader(d);
  const [id, commit, game, operatorKey] = [r.take(32), r.take(32), r.take(32), r.take(32)];
  const [parent, operator, epoch, seq, term, deadline, status, count] = Array.from({ length: 8 }, () => r.u32());
  const members = Array.from({ length: count }, () => ({ account: r.u32(), key: r.take(32) }));
  return { entity, id, commit, game, operatorKey, parent, operator, epoch, seq, term, deadline, status, members };
}

/** Decodes terms for display. */
export function parseTerms(d) {
  const r = new Reader(d);
  return {
    chain: r.take(32), room: r.u32(), id: r.take(32), epoch: r.u32(), seq: r.u32(), parent: r.u32(), operator: r.u32(),
    members: r.many((r) => r.u32()), game: r.take(32), commit: r.take(32), term: r.u32(), validUntil: r.u32(),
  };
}

const roster = (members) => list([...members].sort((a, b) => a - b).map(u32));
const readConsent = (r) => ({ index: r.u32(), serial: r.u32(), digest: r.take(32), fresh: r.u8() === 1 });
const signed = async (signer, c) => ({ index: c.index, serial: c.serial, fresh: c.fresh, sig: await signer.sign(c.digest, true) });

/** Everything about rooms that needs no session. An offer is `{ terms, state, salt, content }`. */
export class Rooms {
  constructor(engine, chain) { Object.assign(this, { engine, chain }); }

  list(world) { return [...this.engine.tables(world).tables.room].map(([entity, d]) => readRoom(entity, d)); }
  /** The room, or null once it has lapsed or its closing record is gone. */
  get(world, entity) { return this.list(world).find((x) => x.entity === entity) ?? null; }
  find(world, terms) { return new Reader(this.engine.call(124, blob(world), blob(terms))).u32(); }
  checkContent(content) { this.engine.call(125, blob(content)); }

  /**
   * An opening for every member and the operator to consent to. `from` is the first state: required
   * for rules the host runs, optional for a race, where it carries on from an earlier room.
   */
  draft(world, { operator, members, content, term = 1200, parent = 0, from = NONE, salt = crypto.getRandomValues(new Uint8Array(32)) }) {
    const r = new Reader(this.engine.call(110, this.chain, blob(world), u32(parent), u32(operator), roster(members), blob(content), salt, u32(term), blob(from)));
    return { terms: r.blob(), state: r.blob(), salt, content };
  }

  /**
   * Checks an offer from someone else and signs it. Refuses a race that does not begin at its
   * start unless `resumed` says you expect that. Compare `offer.state` yourself for other rules.
   */
  async consent(world, offer, signer, { resumed = false } = {}) {
    const c = readConsent(new Reader(this.engine.call(111, this.chain, blob(world), blob(offer.terms), blob(offer.content), offer.salt, blob(offer.state), signer.key)));
    const race = offer.content.length >= 4 && String.fromCharCode(...offer.content.subarray(0, 4)) === 'RACE';
    if (race && !c.fresh && !resumed) throw new Refused('Diverged');
    return signed(signer, c);
  }

  /** The transaction, once every signer has consented. Order does not matter here. */
  termsTx(terms, consents) {
    const all = [...consents].sort((a, b) => a.index - b.index);
    all.forEach((c, i) => { if (c.index !== i) throw new Refused('BadSignature'); });
    return this.engine.call(112, blob(terms), list(all.map((c) => cat(u32(c.serial), c.sig))));
  }
}

/**
 * One party's live copy of a room: a member, the operator or both.
 *
 * `send(message, to)` delivers bytes to `'operator'` or to `'all'` other parties. Messages may be
 * lost, repeated or reordered; call `resend` on a timer. `store` needs `get` and `put`, and must
 * finish a write before `put` resolves.
 *
 * What it saves is an anchor, which is a session, and a log of the messages accepted since, in
 * order. `session` and `view` are derived: only `#apply` and `#anchor` change them, and `load`
 * gets them back by applying the log again.
 *
 * `rules` is only for content other than a race: `step(state, inputs, view)` and, for changes of
 * roster, `rebase(state, from, to)`. Both return the next state's bytes and must be
 * deterministic. `inputs` is a list of `{ seat, account, data }`.
 */
export class RoomClient {
  #tail = Promise.resolve();
  #early = [];
  #committed; // A timer may call resend while a new write is in flight.

  constructor({ rooms, signer, store, send, rules = null }) { Object.assign(this, { rooms, engine: rooms.engine, signer, store, send, rules }); }

  /** Begins at the state the chain holds for `room`, after its terms are final. */
  static async start(options, world, room, { content, salt, state }) {
    const c = new RoomClient(options);
    c.#anchor(c.engine.call(113, blob(world), u32(room), blob(content), salt, blob(state)));
    c.sent = [];
    await c.#save();
    return c;
  }

  /**
   * Resumes a saved room by replaying its log, or returns null. Nothing is signed, sent or
   * written. Refuses a save that does not replay to exactly the session it was made from.
   */
  static async load(options, room) {
    const saved = await options.store.get(`room:${room}`);
    if (!saved) return null;
    const c = new RoomClient(options);
    // Saves from before the log hold `session` and `sent` alone. That session is the anchor.
    const legacy = saved.session && !('anchor' in saved || 'head' in saved || 'log' in saved);
    if (!Array.isArray(saved.sent)) throw new Refused('Diverged');
    if (!legacy && (!saved.anchor || !Array.isArray(saved.log) || !saved.head)) throw new Refused('Diverged');
    c.#anchor(legacy ? saved.session : saved.anchor);
    if (c.view.room.entity !== room) throw new Refused('Diverged');
    c.#checkAnchor();
    c.sent = saved.sent;
    if (!legacy) {
      for (const message of saved.log) c.#apply(message);
      if (saved.log.length !== c.log.length || !same(saved.head, c.#checksum())) throw new Refused('Diverged');
    }
    c.#committed = { session: c.session, sent: c.sent };
    return c;
  }

  get seat() { return this.view.room.members.findIndex((m) => same(m.key, this.signer.key)); }
  get operates() { return same(this.view.room.operatorKey, this.signer.key); }

  /** Signs one input over the current state. Refused if a different one is already in. */
  play(data) {
    return this.#run(async (out) => {
      out.push(['operator', await this.#sign(115, blob(data))]);
    });
  }

  /** Operator: closes the round with the inputs that have arrived. Needs the last state agreed. */
  round() {
    return this.#run(async (out) => {
      const step = await this.#sign(116, blob(this.rules ? this.#next(this.view.inputs) : NONE));
      // Whoever missed the last proof needs it before this step, so a resend starts there.
      const { provenSeq, seq } = this.view;
      this.sent = provenSeq > 0 && provenSeq === seq - 1 ? [['all', this.engine.call(119, blob(this.session))]] : [];
      out.push(['all', step]);
      await this.#ack(out);
    });
  }

  /** Agrees to close the room on the current state. There is no way back, and play stops here. */
  finish() {
    return this.#run(async (out) => {
      out.push(['all', await this.#sign(117, u8(1))]);
      if (this.view.closed) out.push(['all', this.engine.call(119, blob(this.session))]);
    });
  }

  /** Takes a message from the network. Returns whether it changed anything. */
  receive(message) {
    message = new Uint8Array(message); // It may be kept, and the caller may reuse its buffer.
    return this.#run(async (out) => {
      const took = await this.#take(message, out);
      for (let again = took; again;) {
        again = false;
        for (const m of this.#early.splice(0)) {
          again = await this.#take(m, out, true) || again;
        }
      }
      return took;
    });
  }

  /** Sends again whatever the others may still be missing. */
  resend() { return this.#deliver(this.#committed.sent); }

  /** The transaction that records the newest state every member signed, or closes the room. */
  checkTx() { return this.engine.call(120, blob(this.#committed.session)); }

  /** Reads final chain state again. `StaleOpen` means a new roster took over, `NoChannel` that the room ended. */
  sync(world) { return this.#run(async () => this.#observe(this.engine.call(114, blob(world), blob(this.session)))); }

  /** Terms for a new roster, operator or term, from the current agreed state. */
  offerTurn(world, { operator = this.view.room.operator, members = this.view.accounts, term = this.view.room.term } = {}) {
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const given = this.rules ? this.rules.rebase(this.view.agreedState, this.view.accounts, [...members].sort((a, b) => a - b)) : NONE;
    const r = new Reader(this.engine.call(121, this.rooms.chain, blob(world), blob(this.session), u32(operator), roster(members), salt, u32(term), blob(given)));
    return { terms: r.blob(), state: r.blob(), salt, content: this.view.content };
  }

  /**
   * Checks and signs an offer from `offerTurn`. Play stops until the terms land or go stale.
   * Someone leaving gets only `{ terms }`: the new roster's state is not theirs to see.
   */
  consentTurn(world, { terms, state = NONE, salt = ZERO }) {
    return this.#run(async () => {
      const given = this.rules && state.length ? this.rules.rebase(this.view.agreedState, this.view.accounts, parseTerms(terms).members) : NONE;
      const r = new Reader(this.engine.call(122, this.rooms.chain, blob(world), blob(this.session), blob(terms), salt, blob(state), this.signer.key, blob(given)));
      this.#observe(r.blob());
      return readConsent(r);
    }, consent => signed(this.signer, consent));
  }

  // One call at a time. If anything fails before the save, the client is as it was.
  #run(f, afterSave) {
    const run = this.#tail.then(async () => {
      const before = { session: this.session, anchor: this.anchor, log: this.log, sent: this.sent, view: this.view };
      const early = this.#early.slice();
      const out = [];
      let result;
      try {
        result = await f(out);
        // A repeated play still sends, but only one copy needs to survive a crash.
        this.sent = this.sent.slice();
        for (const [to, msg] of out) {
          if (!this.sent.some(([dest, data]) => dest === to && same(data, msg))) this.sent.push([to, msg]);
        }
        // Only an agreed state can be checked on its own later, so only there may the log go.
        if (this.view.agreed && this.log.reduce((n, m) => n + m.length, 0) > MAX_LOG) this.#anchor(this.session);
        await this.#save();
      } catch (e) {
        this.#early = early;
        Object.assign(this, before);
        throw e;
      }
      // A turn hold must be durable before signing. If the signer refuses, keep
      // the same hold in memory and on disk, without a second write.
      if (afterSave) result = await afterSave(result);
      return { result, out };
    });
    this.#tail = run.catch(() => {});
    // Outside the queue, so a transport that answers at once cannot wait on itself.
    return run.then(async ({ result, out }) => {
      await this.#deliver(out);
      return result;
    });
  }

  /** A send that fails is a lost message. `resend` covers it. */
  async #deliver(messages) {
    for (const [to, m] of messages) {
      if (to === 'operator' && this.operates) continue;
      try { await this.send(m.slice(), to); } catch { /* Lost. */ }
    }
  }

  /** Drafts a message, signs it and applies it here first. */
  async #sign(op, arg) {
    const r = new Reader(this.engine.call(op, blob(this.session), this.signer.key, arg));
    const message = cat(r.blob(), await this.signer.sign(r.take(32)));
    this.#apply(message);
    return message;
  }

  /** Starts the log again from `session`. */
  #anchor(session) {
    Object.assign(this, { session, anchor: session, log: [] });
    this.#read();
  }

  /** The chain row and a hold come from chain state, which the log does not carry. */
  #observe(session) { if (!same(session, this.session)) this.#anchor(session); }

  /** An agreed anchor must match the chain's commitment or carry every member's signature. */
  #checkAnchor() {
    const { room, seq, commit, provenSeq } = this.view;
    if (seq === room.seq) {
      if (!same(commit, room.commit)) throw new Refused('Diverged');
    } else if (provenSeq === seq) this.engine.call(118, blob(this.anchor), blob(this.engine.call(119, blob(this.anchor))), blob(NONE));
  }

  /** The only way a message changes the session, live or replayed. */
  #apply(message) {
    const receive = given => this.engine.call(118, blob(this.session), blob(message), blob(given));
    let session;
    try {
      session = receive(NONE);
    } catch (error) {
      // For external rules Blood's take_step verifies ordering, bounds and signatures
      // before external([]) returns BadContent. Only then may the host run the game.
      if (!this.rules || message[0] !== RoomMsg.STEP ||
          !(error instanceof Refused) || error.why !== 'BadContent') throw error;
      const r = new Reader(message.subarray(9 + 32));
      const inputs = r.many(r => {
        const seat = r.u8(), data = r.blob();
        r.take(64);
        return { seat, data, account: this.view.accounts[seat] };
      });
      r.take(64);
      if (!r.done) throw new Refused('Trailing');
      session = receive(this.#next(inputs));
    }
    if (same(session, this.session)) return false; // A repeat. Logging it would let a peer grow the log.
    Object.assign(this, { session, log: [...this.log, message] });
    this.#read();
    return true;
  }

  #next(inputs) { return this.rules.step(this.view.state, inputs, this.view); }

  async #ack(out) {
    if (this.seat < 0) return;
    out.push(['operator', await this.#sign(117, u8(0))]);
    this.#relay(out);
  }

  /** The operator passes on a proof as soon as it is complete, so any member can record it. */
  #relay(out) {
    if (this.operates && this.view.agreed && this.view.provenSeq === this.view.seq) out.push(['all', this.engine.call(119, blob(this.session))]);
  }

  async #take(message, out, buffered = false) {
    if (message.length < 9) throw new Refused('Truncated');
    const head = new Reader(message);
    const kind = head.u8(), epoch = head.u32(), seq = head.u32();
    const complete = this.view.agreed;
    const closed = this.view.closed;
    try { if (!this.#apply(message)) return false; } catch (e) {
      // For another moment: keep it if it is early, drop it if it is late.
      if (!(e instanceof Refused)) throw e;
      if (e.why !== 'BadTick' && !(e.why === 'NotFinished' && kind === RoomMsg.STEP)) {
        if (buffered) return false;
        throw e;
      }
      if (epoch === this.view.room.epoch && seq >= this.view.seq && this.#early.length < EARLY) this.#early.push(message);
      return false;
    }
    if (kind === RoomMsg.STEP) {
      this.sent = [];
      await this.#ack(out);
    } else if (kind === RoomMsg.ACK && (this.view.agreed && !complete || this.view.closed && !closed)) this.#relay(out);
    return true;
  }

  #read() {
    const r = new Reader(this.engine.call(123, blob(this.session)));
    const entity = r.u32();
    const room = readRoom(entity, r.blob());
    const accounts = room.members.map((m) => m.account);
    const v = { room, accounts, seq: r.u32(), commit: r.take(32), agreed: r.u8() === 1, closing: r.u8() === 1, hold: r.u32(), acked: r.u8(), provenSeq: r.u32(), closed: r.u8() === 1 };
    v.state = r.blob();
    v.content = r.blob();
    v.agreedState = r.blob();
    v.inputs = r.many((r) => { const seat = r.u8(); return { seat, account: accounts[seat], data: r.blob() }; });
    this.view = v;
  }

  // Check the exact order as well as the projection. Different message orders
  // may yield identical game bytes, and a pending input has no effect on the root.
  #checksum() {
    const outbox = this.sent.map(([to, data]) => cat(blob(new TextEncoder().encode(to)), blob(data)));
    return this.engine.contentDigest(cat(this.rooms.chain, blob(this.anchor), list(this.log.map(blob)),
      list(outbox), blob(this.session)));
  }

  // One record, so one write is the commit. An older SDK finds no `session` in it and stops,
  // where a stale one would let it sign a step twice.
  async #save() {
    const { anchor, log, sent } = this;
    await this.store.put(`room:${this.view.room.entity}`, { anchor, log, head: this.#checksum(), sent });
    this.#committed = { session: this.session, sent };
  }
}

const TILES = { '.': 0, '#': 1, S: 2, F: 3 };

/** A race course from equal-length rows of `.` floor, `#` wall, `S` start and `F` finish. It needs eight starts. */
export function course(rows, limit = 200) {
  const tiles = rows.flatMap((row) => [...row].map((c) => TILES[c] ?? NaN));
  if (rows.some((row) => row.length !== rows[0].length) || tiles.some(Number.isNaN)) throw new RangeError('a course has equal rows of . # S and F');
  return cat(new TextEncoder().encode('RACE'), u8(rows[0].length), u8(rows.length), Uint8Array.of(limit & 255, limit >> 8), Uint8Array.from(tiles));
}

/** Race state shaped for display. `place` is 0 for a runner still on the course. */
export function raceView(content, state) {
  const width = content[4], height = content[5], limit = content[6] | content[7] << 8;
  const r = new Reader(state);
  const tick = r.u32();
  const runners = r.many((r) => {
    const account = r.u32(), cell = r.u32();
    return { account, x: cell % width, y: Math.floor(cell / width), place: r.u32() };
  });
  return { width, height, limit, tick, runners, tiles: content.slice(8), finished: tick >= limit || runners.every((x) => x.place > 0) };
}

/** A stable name for a room in logs and URLs. */
export const roomName = (room) => hex(room.id.subarray(0, 4));
