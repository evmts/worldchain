// A player: follows and verifies the chain, plays matches locally, and can settle or accuse
// without the hub. No DOM here, so the browser page and the Node tests run the same client.
import { FAULTED, LIVE, Reader, Refused, SETTLED, Tx, blob, cat, hex, name16, parseCertified, parseGenesis, parseOpening, publishBody, same, txMessage, u32, u8, unb64, unframes } from './world.mjs';
import { initialState } from './checkpoint.mjs';
import { Rollback } from './rollback.mjs';
import { Follower, Runtime } from './runtime.mjs';

/** A lease that passed its deadline and left the chain. The other statuses are in world.mjs. */
export const GONE = 3;

/** A lease's status in a lobby, or null if that lobby is from before the lease opened. */
export function leaseStatus(lobby, { lease, deadline }) {
  const row = lobby.leases.find((l) => l.entity === lease);
  return row ? row.status : lobby.height < deadline ? null : GONE;
}

/** Whether no later block can accept an opening: its window closed, or a seat has opened another game. */
export function lapsed(opening, lobby) {
  const { seats, games, validUntil } = parseOpening(opening);
  return lobby.height > validUntil || seats.some((e, i) => lobby.players.find((p) => p.entity === e)?.games > games[i]);
}

// A tick is: number 4, codes 2, seat signatures 128, root 32, hub signature 64.
/** What the hub's signature covers, apart from the history before it. */
const statement = (tick) => cat(tick.slice(0, 6), tick.slice(134, 166));
/** A settlement body that holds only a log and the hub's signature over it. */
const signedLog = (m, ticks) => cat(u32(m.lease), blob(m.map), blob(cat(...ticks.map((t) => t.slice(4, 6)))), u32(0), u32(0), ticks.at(-1).slice(166));
/** The reasons `sessionCommit` gives before it has accepted the hub's signature. */
const UNSIGNED = ['Truncated', 'Trailing', 'BadSignature'];

export class MemoryStore {
  constructor() { this.map = new Map(); }
  async get(k) { return this.map.get(k); }
  async put(k, v) { this.map.set(k, v); }
  async drop(k) { this.map.delete(k); }
}

const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));

/** Posts of one request that may go unanswered. With `post`'s timeout, five losses in a row end before an offer does. */
const LOSSES = 5;
/** Offers that may expire unsigned before a player must ask by hand. Each one holds an opponent too. */
const UNSIGNED_OFFERS = 3;

export class Client {
  /**
   * @param {object} o
   * @param {import('./world.mjs').Engine} o.engine
   * @param {Uint8Array} o.genesis
   * @param {Uint8Array} [o.seed] Disposable seed for headless clients.
   * @param {{key:Uint8Array, act:Function}} [o.signer] May sign asynchronously.
   * @param {string} o.hub Hub base URL.
   * @param {string[]} o.validators Used for blocks and transactions when the hub is gone.
   * @param {{get, put, drop}} [o.store] Survives reloads.
   * @param {{window?:number,tickMs?:number,delayMs?:number,dropEvery?:number}} [o.rollback]
   * @param {(client: Client) => void} [o.onChange]
   */
  constructor({ engine, genesis, seed, signer, hub, validators, store = new MemoryStore(), rollback, onChange = () => {} }) {
    Object.assign(this, { engine, genesis, seed, signer, hub, store, onChange, key: signer?.key ?? engine.public(seed), match: null, offers: [], proofs: [], last: null, wanted: false, accused: null, dropped: 0 });
    this.peers = [hub, ...validators];
    this.predictor = new Rollback(engine, rollback);
    this.delayed = new Set();
    this.sending = Promise.resolve();
  }

  async start({ acceptCheckpoint } = {}) {
    const [node, match, offers, proofs] = await Promise.all(['node', 'match', 'offers', 'proofs'].map((k) => this.store.get(k)));
    const pending = match || offers?.length || proofs?.length || (acceptCheckpoint && (await this.store.get('seat'))?.length);
    const { state, from } = await initialState(this, node, pending, acceptCheckpoint);
    this.verifiedFrom = from;
    this.node = new Follower(this.engine, state);
    this.chain = this.node.view().chain;
    Object.assign(this, { match: match ?? null, offers: offers ?? [], proofs: proofs ?? [] });
    if (this.match) this.look();
    const proof = this.proofs.find((p) => p.lease === this.match?.lease);
    if (proof) this.accused = hex(proof.tx);
    this.runtime = new Runtime({ node: this.node, epochMs: parseGenesis(this.genesis).epochMs, peers: this.peers, follower: true, onChange: (out) => this.changed(out),
      // With no game, opening or proof at stake, `changed` only refreshes the page and saves the head.
      // A game can open and settle within a few blocks, so a player who signed must see each one.
      coalesce: () => !this.match && !this.offers.length && !this.proofs.length && !this.hidden });
    this.refresh();
    this.runtime.start();
    this.advance(); // An idle chain sends nothing that would prompt this.
    this.visibility = () => this.setHidden(!!globalThis.document?.hidden);
    globalThis.document?.addEventListener('visibilitychange', this.visibility);
    globalThis.addEventListener?.('pageshow', this.visibility);
    globalThis.addEventListener?.('online', this.visibility);
    if (globalThis.document?.hidden) this.visibility();
    this.listen();
  }

  // Keep following a match, dispute or pending action until it is safe to sleep.
  setHidden(hidden) {
    if (this.stopped) return;
    this.hidden = hidden;
    const paused = this.runtime.paused;
    const idle = !this.wanted && !this.match && !this.offers.length && !this.proofs.length && !this.raw.pool;
    this.runtime.setPaused(hidden && idle);
    if (this.runtime.paused) this.abort?.abort();
    if (!hidden) {
      if (!paused) {
        this.runtime.nextProbe = 0;
        this.runtime.receive(undefined);
      }
      this.wake?.();
      if (this.match) this.rejoin();
    }
  }

  stop() {
    this.stopped = true;
    globalThis.document?.removeEventListener('visibilitychange', this.visibility);
    globalThis.removeEventListener?.('pageshow', this.visibility);
    globalThis.removeEventListener?.('online', this.visibility);
    this.wake?.();
    this.runtime?.stop();
    this.abort?.abort();
    this.stopPrediction();
  }

  stopPrediction() {
    this.signing = null;
    clearInterval(this.clock);
    clearTimeout(this.repair);
    this.repair = null;
    for (const timer of this.delayed) clearTimeout(timer);
    this.delayed.clear();
  }

  startPrediction() {
    clearInterval(this.clock);
    const m = this.match;
    if (this.stopped || !m || m.frozen || m.view.finished) return;
    this.clock = setInterval(() => this.predict(), this.predictor.settings.tickMs);
  }

  configureRollback(options) {
    this.predictor.configure(options);
    if (this.match) {
      this.predictor.resize(this.match);
      this.startPrediction();
      this.onChange(this);
    }
    return this.predictor.settings;
  }

  scrub(tick) { return this.match ? this.predictor.scrub(this.match, tick) : null; }
  timeline() { return this.match ? this.predictor.timeline(this.match) : []; }

  refresh() {
    const v = this.node.view();
    Object.assign(this, { raw: v, height: v.height, final: this.engine.lobby(v.final), predicted: this.engine.lobby(v.predicted) });
    this.me = this.final.players.find((p) => same(p.key, this.key)) ?? null;
    // What the player sees at once: the tip plus their own unconfirmed transactions.
    this.shadow = this.predicted.players.find((p) => same(p.key, this.key)) ?? null;
  }

  changed(out) {
    this.refresh();
    for (const c of out.finals) this.inspect(c);
    this.advance();
    if (this.hidden) this.setHidden(true);
    if (out.finalized) {
      if (this.proofError) this.saveProofs();
      else if (!this.savingProofs) this.saveHead();
    }
    this.onChange(this);
  }

  saveHead() {
    this.store.put('node', this.verifiedFrom ? { state: this.node.state, from: this.verifiedFrom } : this.node.state);
  }

  // Until the evidence commits, keep both the signed match and the head before
  // settlement. Restarting there re-inspects the same block. Coalesce writes
  // when more blocks arrive while the store is busy.
  async saveProofs() {
    if (!this.store || this.savingProofs) return;
    this.savingProofs = true;
    try {
      let writing;
      do {
        writing = this.proofs;
        await this.store.put('proofs', writing);
      } while (writing !== this.proofs);
    } catch (error) {
      this.proofError = this.refused = error?.message || 'Proof storage failed.';
      this.onChange(this);
      return;
    } finally { this.savingProofs = false; }
    if (this.proofError && this.refused === this.proofError) this.refused = null;
    this.proofError = null;
    if (this.retainedMatch) {
      this.retainedMatch = false;
      this.store.drop('match');
    }
    this.saveHead();
  }

  /** Runs a transaction on the local copy first. Throws `Refused` if the chain would refuse it. */
  submit(tx) {
    this.runtime.receive(txMessage(tx));
    this.refresh();
    this.onChange(this);
  }

  /** Submits a transaction that someone else may have posted first. */
  attempt(tx) { try { this.submit(tx); } catch (e) { if (!(e instanceof Refused)) throw e; } }

  send(kind, body) {
    if (this.signer?.send) return this.signer.send(kind, body, {
      chain: this.chain, world: () => this.raw.predicted, submit: tx => this.submit(tx),
    });
    this.submit(this.engine.signTx(this.seed, this.chain, kind, this.shadow?.nonce ?? 0, body));
  }
  join(name) { return this.send(Tx.JOIN, name16(name)); }
  walk(direction) { return this.send(Tx.WALK, u8(direction)); }

  async setAvatar(bytes) {
    const res = await fetch(`${this.hub}/content`, { method: 'PUT', body: bytes });
    if (!res.ok) throw new Error(`the hub refused the avatar: ${res.status}`);
    return this.send(Tx.PUBLISH, publishBody(this.engine, 1, bytes));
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

  // Pin the requested height once. Chasing a moving tip could starve a seat.
  // The hub takes a repeated `queue` or `sign` once, so an unanswered one is safe to send again.
  async postAtHeight(path, data, choice) {
    const height = this.height;
    let lost = 0;
    for (let attempt = 0; attempt < 20; attempt++) {
      if (this.choice !== choice || !this.wanted || this.match || this.stopped) return;
      const res = await this.post(path, { ...data, height });
      if (res ? res.status !== 425 : ++lost === LOSSES) return res;
      await wait(200);
    }
  }

  async queue(game, operator) {
    if (this.retainedMatch) throw Error('Waiting for proof storage.');
    if (this.match || !this.me) throw Error('Join the lobby first.');
    const hub = operator ?? this.final.players.find(p => p.hub)?.entity;
    const target = game ?? this.final.maps.findLast(m => new Reader(m.row.slice(4)).u32() === hub)?.entity;
    if (!hub || !target) throw Error('Waiting for game publication.');
    this.refused = null;
    this.wanted = true;
    const choice = this.choice = { game: target, hub, unsigned: 0 };
    const res = await this.postAtHeight('queue', { who: this.me.entity, game: target }, choice);
    if (this.choice===choice && !res?.ok && !this.match) {
      this.wanted = false;
      throw Error('Hub could not queue this release.');
    }
  }

  /** Asks for a seat again when the hub may no longer hold one. */
  async requeue() {
    const { choice } = this;
    this.answered(await this.postAtHeight('queue', { who: this.me.entity, game: choice?.game }, choice), choice);
  }

  /** Shows whether the hub took a request, unless the player has moved on. */
  answered(res, choice) {
    if (!this.wanted || this.choice !== choice || this.match || this.stopped) return;
    this.refused = res?.ok ? null : res ? 'Hub returned ' + res.status : 'Hub unavailable';
    this.onChange(this);
  }

  async leaveQueue() {
    this.wanted = false;
    this.choice = null;
    if (this.me) await this.post('leave', { who: this.me.entity });
  }

  /** Server-sent events, read with fetch so that Node and browsers share the code. */
  async listen() {
    let backoff = 300;
    while (!this.stopped) {
      if (this.runtime.paused) {
        await new Promise(resolve => { this.wake = resolve; });
        this.wake = null;
        continue;
      }
      const who = this.me?.entity;
      try {
        this.abort = new AbortController();
        const res = await fetch(`${this.hub}/stream?who=${who ?? ''}`, { signal: this.abort.signal });
        // Catch-up uses a separate HTTP route and still works if SSE is unavailable.
        if (this.match) this.rejoin();
        if (!res.ok || !res.headers.get('content-type')?.startsWith('text/event-stream')) throw Error('No hub stream');
        this.runtime.streaming = true;
        backoff = 300;
        if (!this.connected) { this.connected = true; this.onChange(this); }
        if (!this.match && this.wanted && this.me && !(this.choice?.unsigned >= UNSIGNED_OFFERS)) this.requeue();
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        for (let text = ''; ;) {
          if (who !== this.me?.entity) { this.abort.abort(); break; } // Joined: reopen under the new id.
          const { value, done } = await reader.read();
          if (done) break;
          text += value;
          if (text.length > 256 * 1024) throw new RangeError('Hub stream buffer full');
          for (let cut; (cut = text.indexOf('\n\n')) >= 0; text = text.slice(cut + 2)) {
            const m = text.slice(0, cut).match(/^event: (\w+)\ndata: (.*)$/);
            if (m) this.heard(m[1], JSON.parse(m[2]));
          }
        }
      } catch { /* The hub went away. Blocks still arrive from the validators. */ }
      this.abort?.abort();
      this.runtime.streaming = false;
      if (this.connected && !this.stopped) { this.connected = false; this.onChange(this); }
      if (!this.stopped && !this.runtime.paused) {
        await wait(backoff);
        backoff = Math.min(backoff * 2, 5000);
      }
    }
  }

  heard(event, data) {
    if (event === 'cert') this.runtime.receive(unb64(data.cert), this.hub);
    if (event === 'offer') this.consider(unb64(data.opening)).catch(error => {
      this.refused = error.why ?? error.message;
      this.onChange(this);
    });
    if (event === 'expired' && this.wanted && this.me && !this.match) {
      if (++this.choice.unsigned < UNSIGNED_OFFERS) this.requeue();
      else {
        this.refused ??= 'The offer expired';
        this.onChange(this);
      }
    }
    if (event === 'tick' && data.id === this.match?.id) this.deliverTick(unb64(data.tick));
  }

  /** Simulate latency/loss on the live stream. Recovery remains available,
   * including when the final packet is the one that never arrives. */
  deliverTick(bytes) {
    const m = this.match;
    if (this.stopped || !m || m.frozen) return;
    const { tickMs, delayMs, dropEvery } = this.predictor.settings;
    if (dropEvery && this.predictor.packet(m).drop) {
      if (!this.repair) this.repair = setTimeout(() => {
        this.repair = null;
        if (this.match === m && !m.frozen && !this.stopped) this.resync();
      }, delayMs + tickMs);
      this.onChange(this);
      return;
    }
    if (!delayMs) return this.tick(bytes);
    const timer = setTimeout(() => {
      this.delayed.delete(timer);
      if (this.match === m && !this.stopped) this.tick(bytes);
    }, delayMs);
    this.delayed.add(timer);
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
      let sig, serial = 0;
      const choice = this.choice;
      if (!this.wanted || !this.choice || this.stopped || this.match) return;
      try {
        this.engine.call(103, u32(this.choice.game), u32(this.choice.hub), blob(opening));
        if (this.signer?.open) {
          ({ sig, serial } = await this.signer.open({chain:this.chain,world:this.raw.final,opening,map}));
          if (!this.wanted || this.choice !== choice || this.match || this.stopped) return;
        } else sig = this.engine.openSign(this.seed, this.chain, this.raw.final, opening, map);
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
        this.refused = e.why;
        continue;
      }
      const id = hex(this.engine.openId(opening));
      // Saved before the hub can use the signature, so a reload cannot lose a match it opened.
      this.offers = [...this.offers.filter((x) => x.id !== id), { id, opening, map, seat }];
      await this.store.put('offers', this.offers);
      if (!this.wanted || this.choice !== choice || this.match || this.stopped) return;
      const res = await this.postAtHeight('sign', { id, seat, serial, sig: hex(sig) }, choice);
      if (!res?.ok) this.answered(res, choice); // The hub also accepts, and ignores, a signature that came too late.
      return;
    }
  }

  /**
   * Starts, settles or closes a match as the final chain state changes, and repeats whatever
   * the chain still lacks from this client.
   */
  advance() {
    if (this.advancing) return; // A transaction submitted below reports back here.
    this.advancing = true;
    try { this.begin(); this.end(); this.pursue(); } finally { this.advancing = false; }
  }

  begin() {
    if (this.retainedMatch) return;
    for (const { id, opening, map, seat } of this.match ? [] : this.offers) {
      const lease = this.final.leases.find((l) => hex(l.id) === id && l.status === LIVE);
      if (!lease) continue;
      const start = this.engine.sessionNew(this.raw.final, lease.entity, opening, map);
      // `start` and `ticks` rebuild any earlier session, which is what a proof about the past needs.
      this.match = {
        id, seat, lease: lease.entity, deadline: lease.deadline, seats: lease.seats, opponent: lease.seats[1 - seat], points: this.points(lease.seats),
        map, start, ticks: [], session: start, frozen: null,
      };
      Object.assign(this, { wanted: false, accused: null });
      this.look();
      this.saveMatch(this.match);
      this.post('ready', { id, seat });
      break;
    }
    const kept = this.offers.filter((o) => !lapsed(o.opening, this.final));
    if (kept.length === this.offers.length) return;
    this.offers = kept;
    this.store.put('offers', kept);
  }

  points(seats) { return seats.map((e) => this.final.players.find((p) => p.entity === e).points); }

  end() {
    const m = this.match, status = m ? leaseStatus(this.final, m) : null;
    if (status === null) return;
    if (status === LIVE) {
      if (m.view.finished && !m.frozen && leaseStatus(this.predicted, m) === LIVE) this.settle();
      return;
    }
    // This copy may have missed the last ticks, so a settled score comes from the chain.
    const gems = status === SETTLED ? this.points(m.seats).map((p, i) => p - m.points[i]) : m.view.pawns.map((p) => p.gems);
    this.stopPrediction();
    this.predictor.close(m);
    this.last = { id: m.id, seat: m.seat, gems, rollback: m.rollback, outcome: ['live', 'settled', 'faulted', 'expired'][status] };
    this.match = null;
    if (this.savingProofs || this.proofError) this.retainedMatch = true;
    else this.store.drop('match');
  }

  /** Repeats each accusation until the chain records the fault or can no longer hear it. */
  pursue() {
    const kept = this.proofs.filter((p) => ![FAULTED, GONE].includes(leaseStatus(this.final, p)));
    if (kept.length !== this.proofs.length) {
      this.proofs = kept;
      this.saveProofs();
    }
    for (const p of kept) if ([LIVE, SETTLED].includes(leaseStatus(this.predicted, p))) this.attempt(p.tx);
  }

  look() {
    const m = this.match;
    m.view = this.engine.sessionView(m.session);
    const { request } = this.predictor.load(m);
    if (m.frozen) this.predictor.close(m);
    else if (request) this.sign(m, request);
    this.startPrediction();
  }

  /** A free-running speculative clock, independent of signed hub arrivals. */
  predict() {
    const m = this.match;
    if (!m || m.frozen || m.view.finished || this.stopped) return;
    this.predictor.advance(m);
    this.onChange(this);
  }

  async saveMatch(m) {
    try { await this.store.put('match', m); } catch (error) {
      if (this.match !== m || m.frozen) return;
      this.stopPrediction();
      this.predictor.close(m);
      m.frozen = error.message;
      this.onChange(this);
    }
  }

  /** Serialize posts, including retransmission. Never publish a signature
   * before the store has committed it or after the match has closed. */
  transmit(m, offer, saved) {
    // Rejoin resends all survivors in order once catch-up has finished.
    const defer = this.rejoining === m;
    const send = async () => {
      await saved;
      if (defer || this.match !== m || m.frozen || m.view.finished || !m.sent.some(o => o.base === offer.base)) return;
      const { base, action, sig } = offer;
      return this.post('act', { id: m.id, seat: m.seat, base, action, sig: hex(sig) });
    };
    const result = this.sending.then(send);
    this.sending = result;
    return result;
  }

  /** Capture the verified session before awaiting a wallet. Blood verifies
   * the returned signature against that original head, even after live ticks. */
  sign(m, request) {
    if (!request || this.signing || m.frozen || this.stopped) return;
    const job = this.signing = request;
    const current = () => this.signing === job && this.match === m && !m.frozen && !m.view.finished && !this.stopped;
    const failed = error => {
      if (!current()) return;
      this.signing = null;
      this.refused = error.why ?? error.message;
      this.predictor.cancelDrafts(m);
      this.saveMatch(m);
      this.onChange(this);
    };
    const complete = sig => {
      if (!current()) return;
      this.refused = null;
      const { send, request: next } = this.predictor.signed(m, request, sig);
      this.signing = null;
      const saved = this.saveMatch(m);
      const result = send ? this.transmit(m, send, saved) : saved;
      if (next) this.sign(m, next);
      this.onChange(this);
      return result;
    };
    try {
      const sig = this.signer
        ? this.signer.act(m.session, m.seat, request.action)
        : this.engine.sessionAct(this.seed, m.session, m.seat, request.action);
      return sig?.then ? Promise.resolve(sig).then(complete).catch(failed) : complete(sig);
    } catch (error) { failed(error); }
  }

  /** Additional local inputs are visible immediately and sign on later verified heads. */
  act(action) {
    const m = this.match;
    if (!m || m.frozen || m.view.finished || this.stopped) return;
    const { request } = this.predictor.input(m, action);
    const saved = this.saveMatch(m);
    const result = this.sign(m, request) ?? saved;
    this.onChange(this);
    return result;
  }

  /** Verifies and replays one hub tick, then rebuilds the prediction on top of it. */
  tick(bytes) {
    const m = this.match;
    if (!m || m.frozen || bytes.length < 4) return;
    const n = new Reader(bytes).u32();
    if (n < m.view.tick) return this.late(n, bytes);
    if (n > m.view.tick) return this.resync();
    let session;
    try {
      session = this.engine.sessionCommit(m.session, bytes);
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      if (!UNSIGNED.includes(e.why)) return this.freeze(e.why, this.proof(() => this.engine.sessionAccuse(m.session, bytes)));
      // Noise, or a tick that extends a history this client was never shown. The hub's older
      // ticks tell which, so ask for them, once per tick.
      if (m.audited === n) return;
      m.audited = n;
      return this.resync(0);
    }
    const next = { ...m, session, view: this.engine.sessionView(session) };
    Object.assign(m, next);
    m.ticks.push(bytes);
    let request;
    try { ({ request } = this.predictor.confirm(m)); }
    catch (e) {
      if (!(e instanceof Refused)) throw e;
      console.warn('Prediction reset at verified tick', m.view.tick, e.why);
      m.prediction = null;
      m.sent = [];
      this.predictor.load(m);
    }
    this.dropped = m.rollback.dropped;
    this.saveMatch(m);
    if (m.view.finished) {
      clearInterval(this.clock);
      this.signing = null;
      this.advance();
    } else this.sign(m, request);
    this.onChange(this);
  }

  /**
   * Handles a tick this client already has. The same statement again is a redelivery. Another
   * one matters only if the hub signed it, and Blood checks that before it returns a proof.
   */
  late(n, bytes) {
    const m = this.match, before = m.ticks.slice(0, n);
    if (same(statement(bytes), statement(m.ticks[n]))) return;
    const proof = this.proof(() => this.engine.sessionCompare(m.session, signedLog(m, [...before, bytes])))
      ?? this.proof(() => this.engine.sessionAccuse(before.reduce((s, t) => this.engine.sessionCommit(s, t), m.start), bytes));
    if (proof) this.freeze('Forked', proof);
  }

  /** The fault transaction `f` builds, or null if there is nothing Blood can prove. */
  proof(f) {
    try { return f(); } catch (e) {
      if (!(e instanceof Refused)) throw e;
      return null;
    }
  }

  /** Stops play for good, since anything signed now would extend a history the hub denies. */
  freeze(why, proof) {
    this.match.frozen = why;
    this.stopPrediction();
    this.predictor.close(this.match);
    this.saveMatch(this.match);
    if (proof) this.accuse(proof);
    this.onChange(this);
  }

  async resync(from = this.match.view.tick) {
    const m = this.match;
    let ticks;
    try {
      const res = await fetch(`${this.hub}/ticks/${m.id}?from=${from}`, { signal: AbortSignal.timeout(2000) });
      if (!res.ok) return;
      ticks = unframes(new Uint8Array(await res.arrayBuffer()));
    } catch { return; } // The hub is gone, or its reply was cut short.
    for (const t of ticks) {
      // Stop at a gap. To hand that tick on would ask the hub again at once, without end.
      if (this.stopped || this.match !== m || m.frozen || t.length < 4 || new Reader(t).u32() > m.view.tick) return;
      this.tick(t);
    }
  }

  /** Catches up after the stream dropped, and repeats actions the hub may have lost with it. */
  async rejoin() {
    const m = this.match;
    if (!m || this.rejoining === m) return;
    this.rejoining = m;
    try { await this.resync(); } finally { this.rejoining = null; }
    if (this.match !== m || m.frozen || this.stopped) return;
    await Promise.all(m.sent.map(offer => this.transmit(m, offer)));
    if (this.match === m && !m.frozen && !this.stopped) await this.post('ready', { id: m.id, seat: m.seat });
  }

  /** Both players and the hub post the same bytes, so the pool keeps one copy. */
  settle() { this.attempt(this.engine.sessionSettle(this.match.session)); }

  /** Saves a proof apart from the match, because it stays valid after the match has closed. */
  accuse(tx) {
    const { lease, deadline } = this.match;
    this.accused = hex(tx);
    // A crash may leave both the proof and its original match on disk.
    if (this.proofs?.some(p => same(p.tx, tx))) return;
    this.proofs = [...(this.proofs ?? []), { lease, deadline, tx }];
    this.saveProofs();
    this.attempt(tx);
  }

  /** Looks for a settlement of this match whose history differs from the one seen here. */
  inspect(cert) {
    const m = this.match;
    if (!m) return;
    for (const tx of parseCertified(cert).txs) {
      if (tx.kind !== Tx.SETTLE || new Reader(tx.body).u32() !== m.lease) continue;
      const proof = this.proof(() => this.engine.sessionCompare(m.session, tx.body));
      if (proof) this.accuse(proof); // Null means the same history, or a longer one.
    }
  }
}

// One bot decision per confirmed head. The Blood bot sees the actual cartridge,
// including its movement, contact rules and scoring schedule.
const sampled = new WeakMap();
export function bot(client) {
  const m = client.match;
  if (!m || m.frozen || m.view.finished || sampled.get(m) === m.view.tick) return;
  sampled.set(m,m.view.tick);
  const action = client.engine.call(51,blob(m.session),u8(m.seat))[0];
  if(action) return client.act(action);
}
