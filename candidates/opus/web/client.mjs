// A player: follows and verifies the chain, plays matches locally, and can settle or accuse
// without the hub. No DOM here, so the browser page and the Node tests run the same client.
import { LAG, LIVE, Reader, Refused, Tx, hex, name16, parseCertified, parseGenesis, parseOpening, publishBody, same, txMessage, u8, unb64, unframes } from './world.mjs';
import { Follower, Runtime } from './runtime.mjs';

export class MemoryStore {
  constructor() { this.map = new Map(); }
  async get(k) { return this.map.get(k); }
  async put(k, v) { this.map.set(k, v); }
  async drop(k) { this.map.delete(k); }
}

const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));

export class Client {
  /**
   * @param {object} o
   * @param {import('./world.mjs').Engine} o.engine
   * @param {Uint8Array} o.genesis
   * @param {Uint8Array} o.seed This player's key seed. It never leaves the client.
   * @param {string} o.hub Hub base URL.
   * @param {string[]} o.validators Used for blocks and transactions when the hub is gone.
   * @param {{get, put, drop}} [o.store] Survives reloads.
   * @param {(client: Client) => void} [o.onChange]
   */
  constructor({ engine, genesis, seed, hub, validators, store = new MemoryStore(), onChange = () => {} }) {
    Object.assign(this, { engine, genesis, seed, hub, store, onChange, key: engine.public(seed), match: null, last: null, wanted: false, accused: null, dropped: 0 });
    this.peers = [hub, ...validators];
  }

  async start() {
    const saved = await this.store.get('node');
    this.node = new Follower(this.engine, saved ?? this.engine.nodeNew(this.genesis));
    this.chain = this.node.view().chain;
    this.match = (await this.store.get('match')) ?? null;
    if (this.match) this.look();
    this.runtime = new Runtime({ node: this.node, epochMs: parseGenesis(this.genesis).epochMs, peers: this.peers, follower: true, onChange: (out) => this.changed(out) });
    this.refresh();
    this.runtime.start();
    this.listen();
  }

  stop() { this.stopped = true; this.runtime.stop(); this.abort?.abort(); }

  refresh() {
    const v = this.node.view();
    Object.assign(this, { raw: v, height: v.height, final: this.engine.lobby(v.final), predicted: this.engine.lobby(v.predicted) });
    this.me = this.final.players.find((p) => same(p.key, this.key)) ?? null;
    // What the player sees at once: the tip plus their own unconfirmed transactions.
    this.shadow = this.predicted.players.find((p) => same(p.key, this.key)) ?? null;
  }

  changed(out) {
    this.refresh();
    if (out.finalized) this.store.put('node', this.node.state);
    for (const c of out.finals) this.inspect(c);
    this.advance();
    this.onChange(this);
  }

  /** Runs a transaction on the local copy first. Throws `Refused` if the chain would refuse it. */
  submit(tx) {
    this.runtime.receive(txMessage(tx));
    this.refresh();
    this.onChange(this);
  }

  send(kind, body) { this.submit(this.engine.signTx(this.seed, this.chain, kind, this.shadow?.nonce ?? 0, body)); }
  join(name) { this.send(Tx.JOIN, name16(name)); }
  walk(direction) { this.send(Tx.WALK, u8(direction)); }

  async setAvatar(bytes) {
    await fetch(`${this.hub}/content`, { method: 'PUT', body: bytes });
    this.send(Tx.PUBLISH, publishBody(this.engine, 1, bytes));
  }

  /** Content bytes for a chain row, or null if they are missing or do not match its hash. */
  async content(row) {
    try {
      const res = await fetch(`${this.hub}/content/${hex(row.slice(8))}`, { signal: AbortSignal.timeout(2000) });
      if (!res.ok) return null;
      const bytes = new Uint8Array(await res.arrayBuffer());
      this.engine.checkContent(row, bytes);
      return bytes;
    } catch { return null; }
  }

  post(path, data) {
    return fetch(`${this.hub}/${path}`, { method: 'POST', body: JSON.stringify(data), signal: AbortSignal.timeout(2000) }).catch(() => null);
  }

  async queue() { this.wanted = true; await this.post('queue', { who: this.me.entity }); }

  /** Server-sent events, read with fetch so that Node and browsers share the code. */
  async listen() {
    while (!this.stopped) {
      const who = this.me?.entity;
      try {
        this.abort = new AbortController();
        const res = await fetch(`${this.hub}/stream?who=${who ?? ''}`, { signal: this.abort.signal });
        if (this.match) this.resync().then(() => this.post('ready', { id: this.match?.id, seat: this.match?.seat }));
        else if (this.wanted && this.me) this.post('queue', { who });
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        for (let text = ''; ;) {
          if (who !== this.me?.entity) { this.abort.abort(); break; } // Joined: reopen under the new id.
          const { value, done } = await reader.read();
          if (done) break;
          text += value;
          for (let cut; (cut = text.indexOf('\n\n')) >= 0; text = text.slice(cut + 2)) {
            const m = text.slice(0, cut).match(/^event: (\w+)\ndata: (.*)$/);
            if (m) this.heard(m[1], JSON.parse(m[2]));
          }
        }
      } catch { /* The hub went away. Blocks still arrive from the validators. */ }
      if (!this.stopped) await wait(300);
    }
  }

  heard(event, data) {
    if (event === 'cert') this.runtime.receive(unb64(data.cert), this.hub);
    if (event === 'offer') this.consider(unb64(data.opening));
    if (event === 'tick' && data.id === this.match?.id) this.tick(unb64(data.tick));
  }

  /**
   * Signs an opening only if this client asked to play and its own chain copy accepts it. That
   * copy can trail the hub's by a block, so a refusal is tried again before giving up.
   */
  async consider(opening) {
    const o = parseOpening(opening);
    for (let tries = 0; tries < 10 && this.wanted && !this.match && !this.stopped; tries++, await wait(300)) {
      const seat = o.seats.indexOf(this.me?.entity);
      const row = this.final.maps.find((m) => m.entity === o.map)?.row;
      const map = seat >= 0 && row && await this.content(row);
      if (!map) continue;
      let sig;
      try { sig = this.engine.openSign(this.seed, this.chain, this.raw.final, opening, map); } catch (e) {
        if (!(e instanceof Refused)) throw e;
        this.refused = e.why;
        continue;
      }
      this.offer = { id: hex(this.engine.openId(opening)), opening, map, seat };
      await this.post('sign', { id: this.offer.id, seat, sig: hex(sig) });
      return;
    }
  }

  /** Starts, settles or closes a match as the final chain state changes. */
  advance() {
    if (this.offer && !this.match) {
      const lease = this.final.leases.find((l) => hex(l.id) === this.offer.id && l.status === LIVE);
      if (lease) {
        const { id, opening, map, seat } = this.offer;
        this.match = { id, seat, lease: lease.entity, opponent: lease.seats[1 - seat], frozen: null, session: this.engine.sessionNew(this.raw.final, lease.entity, opening, map) };
        this.wanted = false;
        this.offer = null;
        this.accused = null;
        this.look();
        this.store.put('match', this.match);
        this.post('ready', { id, seat });
      }
    }
    const m = this.match;
    if (!m) return;
    const lease = this.final.leases.find((l) => l.entity === m.lease);
    if (lease?.status === LIVE) return;
    this.last = { id: m.id, seat: m.seat, gems: m.view.pawns.map((p) => p.gems), outcome: ['live', 'settled', 'faulted'][lease?.status] ?? 'expired' };
    this.match = null;
    this.store.drop('match');
  }

  look() {
    const m = this.match;
    m.view = this.engine.sessionView(m.session);
    m.sent ??= [];
    this.predict();
  }

  /** What the player sees: the confirmed state plus their own actions still in flight. */
  predict() {
    const m = this.match;
    m.shown = m.sent.length ? this.engine.sessionView(m.session, m.sent.map(({ action }) => (m.seat === 0 ? [action, 0] : [0, action]))) : m.view;
  }

  /** Signs an action over the current head, shows its result at once and sends it. */
  act(action) {
    const m = this.match, base = m?.view.tick;
    if (!m || m.frozen || m.view.finished || m.shown.finished || m.sent.length > LAG || m.sent.at(-1)?.base === base) return;
    const sig = this.engine.sessionAct(this.seed, m.session, m.seat, action);
    m.sent.push({ base, action });
    this.predict();
    this.onChange(this);
    return this.post('act', { id: m.id, seat: m.seat, base, action, sig: hex(sig) });
  }

  /** Verifies and replays one hub tick, then rebuilds the prediction on top of it. */
  tick(bytes) {
    const m = this.match;
    if (!m || m.frozen) return;
    const n = new Reader(bytes).u32();
    if (n < m.view.tick) return;
    if (n > m.view.tick) return this.resync();
    try {
      m.session = this.engine.sessionCommit(m.session, bytes);
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      m.frozen = e.why;
      if (e.why === 'Diverged') this.accuse(this.engine.sessionAccuse(m.session, bytes));
      this.onChange(this);
      return;
    }
    const landed = bytes[4 + m.seat];
    const base = landed ? n - (landed >> 3) : -1;
    // An action is settled once it lands, once a later one lands, or once it is too old.
    const open = m.sent.filter((s) => s.base > base && n + 1 - s.base <= LAG);
    this.dropped += m.sent.length - open.length - (landed ? 1 : 0);
    m.sent = open;
    this.look();
    this.store.put('match', m);
    if (m.view.finished) this.settle();
    this.onChange(this);
  }

  async resync() {
    const m = this.match;
    const res = await fetch(`${this.hub}/ticks/${m.id}?from=${m.view.tick}`).catch(() => null);
    if (res?.ok) for (const t of unframes(new Uint8Array(await res.arrayBuffer()))) if (this.match === m) this.tick(t);
  }

  /** Both players and the hub post the same bytes, so the pool keeps one copy. */
  settle() {
    try { this.submit(this.engine.sessionSettle(this.match.session)); } catch (e) { if (!(e instanceof Refused)) throw e; }
  }

  accuse(tx) {
    this.accused = hex(tx);
    try { this.submit(tx); } catch (e) { if (!(e instanceof Refused)) throw e; }
  }

  /** Looks for a settlement of this match whose history differs from the one seen here. */
  inspect(cert) {
    const m = this.match;
    if (!m) return;
    for (const tx of parseCertified(cert).txs) {
      if (tx.kind !== Tx.SETTLE || new Reader(tx.body).u32() !== m.lease) continue;
      let proof;
      try { proof = this.engine.sessionCompare(m.session, tx.body); } catch (e) {
        if (e instanceof Refused) continue; // The same history, or a longer one.
        throw e;
      }
      this.accuse(proof);
    }
  }
}

/** A greedy player: a step along the shortest path to the nearest gem. */
export function greedy({ tiles, pawns, gems }, seat) {
  const at = (p) => p.y * 8 + p.x;
  const goals = new Set(gems.map(at)), other = at(pawns[1 - seat]);
  const seen = new Set([at(pawns[seat])]);
  for (let edge = [[at(pawns[seat]), 0]]; edge.length;) {
    const next = [];
    for (const [c, first] of edge) {
      if (goals.has(c)) return first;
      for (const [move, to, ok] of [[1, c - 8, c > 7], [2, c + 8, c < 56], [3, c - 1, c % 8 > 0], [4, c + 1, c % 8 < 7]]) {
        if (!ok || tiles[to] === 1 || to === other || seen.has(to)) continue;
        seen.add(to);
        next.push([to, first || move]);
      }
    }
    edge = next;
  }
  return 0;
}

