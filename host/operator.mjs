// A game operator: follows the chain, pairs players and orders their actions.
// Blood makes every rule decision here. The host supplies storage and time: hub.mjs uses files and
// timers, and cloud/operator.mjs uses SQLite and alarms. Nothing here may import a Node-only module.
import { createHash } from 'node:crypto';
import { Reader, Refused, Tx, b64, blob, cat, epochNow, frames, hex, parseGenesis, parseOpening, publishBody, same, txMessage, u32, unframes, unhex, LIVE } from '../web/world.mjs';
import { lapsed, leaseStatus } from '../web/client.mjs';
import { Runtime } from '../web/runtime.mjs';

const OFFER_MS = 15_000;
/** How long a match waits for both players before it plays without them. */
export const READY_MS = 5_000;
/** The chain commits to no larger content. Matches `world.chain.MAX_CONTENT`. */
export const MAX_CONTENT = 65_536;
export const MAX_STREAMS = 256;
/** Bytes a stream may hold for a slow reader, who reconnects and repairs from the tick log. */
export const MAX_BACKLOG = 256 * 1024;
/** Files kept for content that no chain row names, such as an upload whose transaction is pending. */
const SPARE = 64;
const ID = /^[0-9a-f]{64}$/;

const sha = (b) => new Uint8Array(createHash('sha256').update(b).digest());

/**
 * A host extends this with a clock for its matches:
 * `hold(m)` calls `play(m)` after READY_MS, `play(m)` calls `step(m)` every `tickMs` unless the
 * match is done or already playing, and `halt(m)` ends both.
 */
export class Operator {
  /**
   * @param {object} o
   * @param {{view, handle}} o.node Follows the chain without voting.
   * @param {{put, get, drop, list}} o.files Durable bytes by kind and name. `put` replaces a whole
   *   value or nothing. `get` returns null if there is none. `list` names a kind, oldest first.
   * @param {() => number} [o.now] Milliseconds, as `Date.now` gives.
   */
  constructor({ engine, genesis, seed, node, files, peers, map, shell, tickMs = 100, bond = 500, now = Date.now }) {
    Object.assign(this, { engine, seed, node, files, map, shell, tickMs, bond, now, key: engine.public(seed), waiting: [], choices: new Map(), offers: new Map(), matches: new Map(), replays: new Map(), streams: new Set() });
    this.chain = node.view().chain;
    this.epochMs = parseGenesis(genesis).epochMs;
    this.runtime = new Runtime({ node, epochMs: this.epochMs, peers, follower: true, onChange: (out) => this.changed(out) });
    this.store(map);
    this.resume();
  }

  lobby(which = 'final') { return this.engine.lobby(this.node.view()[which]); }
  me(lobby) { return lobby.players.find((p) => same(p.key, this.key)); }
  submit(tx) { return this.runtime.receive(txMessage(tx)); }
  /** Submits a transaction that a player may have posted first. */
  attempt(tx) { try { this.submit(tx); } catch (e) { if (!(e instanceof Refused)) throw e; } }

  /** Bonds and publishes the map. Safe to call until the chain shows both. */
  setUp() {
    if (this.ready) return;
    const now = this.lobby('predicted');
    const me = this.me(now);
    if (!me) throw new Error('genesis grants this hub nothing');
    const mapRow = now.maps.find((m) => new Reader(m.row.slice(4)).u32() === me?.entity && same(m.row.slice(8), this.engine.contentDigest(this.map)));
    if (!me.hub) this.attempt(this.engine.signTx(this.seed, this.chain, Tx.BOND, me.nonce, u32(this.bond)));
    else if (!mapRow) this.attempt(this.engine.signTx(this.seed, this.chain, Tx.PUBLISH, me.nonce, publishBody(this.engine, 0, this.map)));
    this.recognize();
  }

  /** Opens for play if the final chain shows the bond and the map. Submits nothing. */
  recognize() {
    const final = this.lobby(), me = this.me(final);
    const at = final.maps.find((m) => new Reader(m.row.slice(4)).u32() === me?.entity && same(m.row.slice(8), this.engine.contentDigest(this.map)));
    if (me?.hub && at) Object.assign(this, { ready: true, entity: me.entity, mapEntity: at.entity });
  }

  /** Saves content under its hash, and drops the oldest files that no chain row names. */
  store(bytes) {
    if (bytes.length > MAX_CONTENT) throw Object.assign(new Error('too large'), { status: 413 });
    const id = hex(this.engine.contentDigest(bytes));
    if (this.load(id)) return id;
    const view = this.node.view(), kept = new Set([hex(this.engine.contentDigest(this.map))]);
    for (const l of [view.final, view.predicted].map((w) => this.engine.lobby(w))) {
      for (const row of [...l.maps.map((m) => m.row), ...l.players.flatMap((p) => p.avatar ?? [])]) kept.add(hex(row.slice(8)));
    }
    const spare = this.files.list('content').filter((f) => !kept.has(f));
    for (const f of spare.slice(0, Math.max(0, spare.length - SPARE + 1))) this.files.drop('content', f);
    this.files.put('content', id, bytes);
    return id;
  }

  /** Content by hash, or null. The name is the check, so a damaged file reads as a missing one. */
  load(id) {
    const bytes = ID.test(id) ? this.files.get('content', id) : null;
    return bytes && hex(this.engine.contentDigest(bytes)) === id ? bytes : null;
  }

  emit(event, data, only) {
    for (const s of this.streams) if (!only || only.includes(s.who)) s.send(event, data);
  }

  changed(out) {
    // A player can predict the next tick locally. Only ship the finalized
    // block once. The client still verifies the certificate and executes it.
    for (const c of out.finals ?? []) this.emit('cert', { cert: b64(c) });
  }

  enqueue(seats) { for (const e of seats) if (!this.waiting.includes(e)) this.waiting.push(e); }

  pairUp(now = this.now()) {
    for (const [id, o] of this.offers) {
      if (o.tx || now - o.at < OFFER_MS) continue;
      this.offers.delete(id);
      // A player who signed waits again, unless they left. The other may be gone, so has to ask.
      this.enqueue(o.seats.filter((e, i) => o.sigs[i] && this.choices.has(e)));
      this.emit('expired', { id }, o.seats.filter((_, i) => !o.sigs[i]));
    }
    const busy = [...this.offers.values()].flatMap((o) => o.seats);
    const free = this.waiting.filter((e) => !busy.includes(e));
    if (!this.ready || free.length < 2) return;
    // Match only players asking for the same immutable release. Do not let an
    // unavailable release or a player alone at a table block other games.
    const groups = new Map();
    for (const who of free) {
      const game = this.choices.get(who) ?? this.mapEntity;
      if (!groups.has(game)) groups.set(game, []);
      groups.get(game).push(who);
    }
    const world = this.node.view().final;
    for (const [game, waiting] of groups) {
      if (waiting.length < 2) continue;
      const row = this.engine.lobby(world).maps.find(m => m.entity === game)?.row;
      const map = row && this.load(hex(row.slice(8)));
      if (!map) continue;
      let opening;
      try {
        this.engine.call(102, blob(map));
        opening = this.engine.pair(this.chain, world, this.entity, game, waiting);
      } catch (e) {
        if (e instanceof Refused) continue;
        throw e;
      }
      this.offer(opening, map, now);
      return;
    }
  }

  offer(opening, map, now) {
    const { seats } = parseOpening(opening);
    this.waiting = this.waiting.filter((e) => !seats.includes(e));
    const id = hex(this.engine.openId(opening));
    this.offers.set(id, { opening, map, seats, sigs: [null, null], serials: [0, 0], ready: new Set(), at: now, tx: null });
    this.emit('offer', { id, opening: b64(opening) }, seats);
  }

  /** Takes a seat's signature. `serial` names the access key's grant that made it, 0 the root key. */
  sign(id, seat, sig, serial = 0) {
    const o = this.offers.get(id);
    if (!o || o.tx || !(seat in o.sigs)) return;
    const { final } = this.node.view();
    this.engine.openVerify(final, o.opening, seat, serial, sig);
    o.sigs[seat] = sig;
    o.serials[seat] = serial;
    if (!o.sigs.every(Boolean)) return;
    const mine = this.engine.openSign(this.seed, this.chain, final, o.opening, o.map);
    o.tx = this.engine.openTx(o.opening, o.serials, [...o.sigs, mine]);
    // Saved first: once the chain can hold this opening, the hub owes both seats a match.
    this.seal('openings', id, cat(blob(o.opening), blob(o.map), blob(o.tx)));
    this.attempt(o.tx);
  }

  /**
   * Compares what this hub signed with the chain, and repeats what the chain lacks. A crash after
   * any durable write therefore loses nothing. Openings and settlements apply once, so
   * repeating them is safe.
   */
  follow() {
    const signed = [...this.offers].filter(([, o]) => o.tx);
    if (!signed.length && !this.matches.size) return;
    const view = this.node.view(), final = this.engine.lobby(view.final), next = this.engine.lobby(view.predicted);
    for (const [id, o] of signed) {
      const at = (l) => l.leases.find((x) => hex(x.id) === id), lease = at(final);
      if (this.matches.has(id)) this.forget('openings', id); // Stopped between `begin`'s two writes.
      else if (lease?.status === LIVE) this.begin(id, o, lease, view.final);
      else if (lapsed(o.opening, final)) { this.forget('openings', id); for (const who of o.seats) this.choices.set(who, parseOpening(o.opening).map); this.enqueue(o.seats); }
      else if (!at(next)) this.attempt(o.tx);
    }
    for (const m of [...this.matches.values()]) {
      const status = leaseStatus(final, m);
      if (status !== null && status !== LIVE) {
        this.halt(m);
        // A spectator can be one poll behind finality. Retain only public
        // material, capped to the last 64 games in this process.
        this.replays.set(m.id,{opening:m.session.slice(0,92),ticks:m.ticks});
        if(this.replays.size>64)this.replays.delete(this.replays.keys().next().value);
        this.forget('matches', m.id);
      } else if (m.done && leaseStatus(next, m) === LIVE) this.attempt(this.engine.sessionSettle(m.session));
    }
  }

  forget(kind, id) {
    (kind === 'matches' ? this.matches : this.offers).delete(id);
    this.files.drop(kind, id);
  }

  /** Starts a match. Its lease is final, so no fork can take the seats back. */
  begin(id, o, lease, final) {
    const m = { id, seats: lease.seats, lease: lease.entity, deadline: lease.deadline, session: this.engine.sessionNew(final, lease.entity, o.opening, o.map), ticks: [], ready: o.ready };
    this.matches.set(id, m);
    this.save(m); // Before the opening goes, so that a restart cannot start the match over.
    this.forget('openings', id);
    this.waiting = this.waiting.filter((e) => !m.seats.includes(e));
    if (m.ready.size === 2) this.play(m); else this.hold(m);
  }

  readyUp(id, seat) {
    if (seat !== 0 && seat !== 1) return;
    // A player may see the final lease before this hub does.
    const m = this.matches.get(id) ?? this.offers.get(id);
    m?.ready.add(seat);
    if (m?.session && m.ready.size === 2) this.play(m);
  }

  /** Signs and sends the next tick, or settles a match that has had its last. */
  step(m) {
    if (this.engine.sessionView(m.session).finished) return this.finish(m);
    const { session, tick } = this.engine.sessionTick(this.seed, m.session);
    m.session = session;
    m.ticks.push(tick);
    this.save(m); // Before anyone sees the tick, so a restart cannot sign another version.
    this.emit('tick', { id: m.id, tick: b64(tick) }, m.seats);
  }

  finish(m) {
    this.halt(m);
    m.done = true; // From here `follow` repeats the settlement until the chain has one.
    this.attempt(this.engine.sessionSettle(m.session));
  }

  save(m) { this.seal('matches', m.id, cat(...m.seats.map(u32), u32(m.lease), u32(m.deadline), blob(m.session), frames(m.ticks))); }

  /**
   * Saves and reads what this hub signed. A damaged file stops the hub, because playing on from a
   * wrong history means signing a second one, and that costs the stake.
   */
  seal(kind, id, b) { this.files.put(kind, id, cat(sha(b), b)); }
  unseal(kind, id) {
    const d = this.files.get(kind, id), b = d.slice(32);
    if (!same(d.slice(0, 32), sha(b))) throw new Error(`${kind}/${id} is damaged; a hub must not guess what it signed`);
    return new Reader(b);
  }

  /** Picks up the openings and matches a previous process left behind. */
  resume() {
    const saved = (kind) => this.files.list(kind).filter((f) => ID.test(f)).map((id) => [id, this.unseal(kind, id)]);
    for (const [id, r] of saved('openings')) {
      const opening = r.blob();
      this.offers.set(id, { opening, map: r.blob(), tx: r.blob(), seats: parseOpening(opening).seats, sigs: [], ready: new Set() });
    }
    for (const [id, r] of saved('matches')) {
      const m = { id, seats: [r.u32(), r.u32()], lease: r.u32(), deadline: r.u32(), session: r.blob(), ticks: unframes(r.b.slice(r.at)), ready: new Set() };
      m.done = this.engine.sessionView(m.session).finished;
      this.matches.set(id, m);
      if (!m.done) this.hold(m);
    }
  }

  /** Adds an open stream, and repeats an offer that the player's last stream may have dropped. */
  listen(s) {
    this.streams.add(s);
    for (const [id, o] of this.offers) if (!o.tx && o.seats.includes(s.who)) s.send('offer', { id, opening: b64(o.opening) });
  }

  /**
   * Answers every request except a stream: bytes, a plain object for JSON, or null if there is
   * nothing here. `read` returns the request body.
   */
  async answer(method, url, read) {
    const [, head, arg] = url.pathname.split('/');
    if (head === 'info') return { shell: this.shell, defaultGame: this.mapEntity, chain: hex(this.chain), epochMs: this.epochMs, tickMs: this.tickMs, peers: this.runtime.peers, hub: this.entity ?? null, epoch: epochNow(this.epochMs) };
    if (head === 'content' && method === 'PUT') return { id: this.store(await read()) };
    if (head === 'content') return this.load(arg);
    if (head === 'opening') {
      const match = this.matches.get(arg);
      // Only the public signed opening, never the queue or private storage.
      return match ? match.session.slice(0, 92) : this.offers.get(arg)?.opening ?? this.replays.get(arg)?.opening ?? null;
    }
    if (head === 'ticks') return frames((this.matches.get(arg)?.ticks ?? this.replays.get(arg)?.ticks ?? []).slice(Number(url.searchParams.get('from'))));
    if (method !== 'POST') return null;
    const m = JSON.parse(new TextDecoder().decode(await read()));
    // A player can finalize an access grant before our observer sees it.
    // Wait for that prefix before reserving a seat or checking its signature.
    if ((head === 'queue' || head === 'sign') && m.height !== undefined) {
      if (!Number.isSafeInteger(m.height) || m.height < 0) throw Object.assign(Error('Bad height'), { status: 400 });
      if (this.node.view().height < m.height) {
        this.syncWaits = (this.syncWaits ?? 0) + 1;
        throw Object.assign(Error('Hub is still syncing the player'), { status: 425 });
      }
    }
    if (head === 'queue') {
      const lobby = this.lobby();
      const game = m.game ?? this.mapEntity;
      const row = lobby.maps.find(r => r.entity === game)?.row;
      const player = lobby.players.find(p => p.entity === m.who);
      const bytes = row && this.load(hex(row.slice(8)));
      if(!player||!row)throw Object.assign(Error('Hub is still syncing this seat or game'),{status:425});
      if (player.entity === this.entity || !bytes) return null;
      this.engine.call(102, blob(bytes));
      this.choices.set(m.who, game);
      this.enqueue([m.who]);
      return { game };
    }
    if (head === 'leave') { this.choices.delete(m.who); this.waiting = this.waiting.filter((e) => e !== m.who); return {}; }
    if (head === 'sign') { this.sign(m.id, m.seat, unhex(m.sig), m.serial ?? 0); return {}; }
    if (head === 'ready') { this.readyUp(m.id, m.seat); return {}; }
    if (head === 'act') {
      const match = this.matches.get(m.id);
      if (!match) return null;
      match.session = this.engine.sessionOffer(match.session, m.seat, m.base, m.action, unhex(m.sig));
      return {};
    }
    return null;
  }
}
