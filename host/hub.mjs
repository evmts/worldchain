// A game operator: follows the chain, pairs players, orders their actions and serves the page.
// Blood makes every rule decision here. This file owns timers, sockets and files.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Engine, Reader, Refused, Tx, b64, blob, cat, epochNow, frames, hex, parseGenesis, parseOpening, publishBody, same, txMessage, u32, unframes, unhex, LIVE } from '../web/world.mjs';
import { lapsed, leaseStatus } from '../web/client.mjs';
import { Runtime } from '../web/runtime.mjs';
import { ChainNode, writeAtomic } from './node.mjs';
import { body, serve } from './http.mjs';

const OFFER_MS = 15_000, READY_MS = 5_000;
/** The chain commits to no larger content. Matches `world.chain.MAX_CONTENT`. */
const MAX_CONTENT = 65_536;
/** Files kept for content that no chain row names, such as an upload whose transaction is pending. */
const SPARE = 64;
const ID = /^[0-9a-f]{64}$/;
const WEB = fileURLToPath(new URL('../web/', import.meta.url));
const FILES = { '/arcade.css': ['arcade.css', 'text/css; charset=utf-8'], '/': ['index.html', 'text/html; charset=utf-8'], ...Object.fromEntries(['world', 'checkpoint', 'runtime', 'client', 'ui', 'arcade', 'catalog', 'studio', 'wallet', 'rollback', 'pong', 'account', 'view', 'rooms', 'offline'].map((n) => [`/${n}.mjs`, [`${n}.mjs`, 'text/javascript; charset=utf-8']])) };

/**
 * Saves and reads what this hub signed. A damaged file stops the hub, because playing on from a
 * wrong history means signing a second one, and that costs the stake.
 */
const sha = (b) => new Uint8Array(createHash('sha256').update(b).digest());
const seal = (file, b) => writeAtomic(file, cat(sha(b), b));
function unseal(file) {
  const d = new Uint8Array(fs.readFileSync(file)), b = d.slice(32);
  if (!same(d.slice(0, 32), sha(b))) throw new Error(`${file} is damaged; a hub must not guess what it signed`);
  return new Reader(b);
}

export class Hub {
  constructor({ engine, genesis, seed, dir, peers, map, tickMs = 100, bond = 500 }) {
    Object.assign(this, { engine, seed, dir, map, tickMs, bond, key: engine.public(seed), waiting: [], choices: new Map(), offers: new Map(), matches: new Map(), replays: new Map(), streams: new Set() });
    this.node = new ChainNode({ engine, genesis, dir: path.join(dir, 'chain') });
    this.chain = this.node.view().chain;
    const shell = createHash('sha256').update(genesis);
    for (const [name] of Object.values(FILES)) shell.update(fs.readFileSync(path.join(WEB,name)));
    this.shell = shell.digest('hex');
    this.runtime = new Runtime({ node: this.node, epochMs: parseGenesis(genesis).epochMs, peers, follower: true, onChange: (out) => this.changed(out) });
    this.epochMs = parseGenesis(genesis).epochMs;
    for (const d of ['content', 'openings', 'matches']) fs.mkdirSync(path.join(dir, d), { recursive: true });
    this.store(map);
    this.resume();
  }

  start() {
    const beat = () => { this.setUp(); this.pairUp(); this.follow(); };
    this.runtime.start();
    beat();
    this.timer = setInterval(beat, 250);
    this.keepalive = setInterval(() => {
      for (const { res } of this.streams) if (!res.destroyed && !res.writableEnded && !res.writableLength) res.write(': ping\n\n');
    }, 15000);
  }

  stop() {
    clearInterval(this.timer);
    clearInterval(this.keepalive);
    this.runtime.stop();
    for (const m of this.matches.values()) { clearInterval(m.timer); clearTimeout(m.wait); }
    for (const s of this.streams) s.res.end();
    this.node.close();
  }

  lobby(which = 'final') { return this.engine.lobby(this.node.view()[which]); }
  me(lobby) { return lobby.players.find((p) => same(p.key, this.key)); }
  submit(tx) { return this.runtime.receive(txMessage(tx)); }
  /** Submits a transaction that a player may have posted first. */
  attempt(tx) { try { this.submit(tx); } catch (e) { if (!(e instanceof Refused)) throw e; } }
  file(kind, id) { return path.join(this.dir, kind, id); }

  /** Bonds and publishes the map. Safe to call until the chain shows both. */
  setUp() {
    if (this.ready) return;
    const now = this.lobby('predicted');
    const me = this.me(now);
    if (!me) throw new Error('genesis grants this hub nothing');
    const mapRow = now.maps.find((m) => same(m.row.slice(8), this.engine.contentDigest(this.map)));
    if (!me.hub) this.submit(this.engine.signTx(this.seed, this.chain, Tx.BOND, me.nonce, u32(this.bond)));
    else if (!mapRow) this.submit(this.engine.signTx(this.seed, this.chain, Tx.PUBLISH, me.nonce, publishBody(this.engine, 0, this.map)));
    const final = this.lobby();
    const at = final.maps.find((m) => same(m.row.slice(8), this.engine.contentDigest(this.map)));
    if (this.me(final).hub && at) Object.assign(this, { ready: true, entity: this.me(final).entity, mapEntity: at.entity });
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
    const age = (f) => fs.statSync(this.file('content', f)).mtimeMs;
    const spare = fs.readdirSync(path.join(this.dir, 'content')).filter((f) => !kept.has(f)).sort((a, b) => age(a) - age(b));
    for (const f of spare.slice(0, Math.max(0, spare.length - SPARE + 1))) fs.rmSync(this.file('content', f));
    writeAtomic(this.file('content', id), bytes);
    return id;
  }

  /** Content by hash, or null. The name is the check, so a damaged file reads as a missing one. */
  load(id) {
    if (!ID.test(id) || !fs.existsSync(this.file('content', id))) return null;
    const bytes = new Uint8Array(fs.readFileSync(this.file('content', id)));
    return hex(this.engine.contentDigest(bytes)) === id ? bytes : null;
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

  pairUp() {
    const now = Date.now();
    for (const [id, o] of this.offers) {
      if (o.tx || now - o.at < OFFER_MS) continue;
      this.offers.delete(id);
      this.enqueue(o.seats.filter((_, i) => o.sigs[i]));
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
    seal(this.file('openings', id), cat(blob(o.opening), blob(o.map), blob(o.tx)));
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
        clearInterval(m.timer);
        clearTimeout(m.wait);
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
    fs.rmSync(this.file(kind, id), { force: true });
  }

  /** Starts a match. Its lease is final, so no fork can take the seats back. */
  begin(id, o, lease, final) {
    const m = { id, seats: lease.seats, lease: lease.entity, deadline: lease.deadline, session: this.engine.sessionNew(final, lease.entity, o.opening, o.map), ticks: [], ready: o.ready };
    this.matches.set(id, m);
    this.save(m); // Before the opening goes, so that a restart cannot start the match over.
    this.forget('openings', id);
    this.waiting = this.waiting.filter((e) => !m.seats.includes(e));
    if (m.ready.size === 2) this.play(m); else m.wait = setTimeout(() => this.play(m), READY_MS);
  }

  readyUp(id, seat) {
    // A player may see the final lease before this hub does.
    const m = this.matches.get(id) ?? this.offers.get(id);
    m?.ready.add(seat);
    if (m?.session && m.ready.size === 2) this.play(m);
  }

  play(m) {
    clearTimeout(m.wait);
    if (m.timer || m.done) return;
    m.timer = setInterval(() => {
      if (this.engine.sessionView(m.session).finished) return this.finish(m);
      const { session, tick } = this.engine.sessionTick(this.seed, m.session);
      m.session = session;
      m.ticks.push(tick);
      this.save(m); // Before anyone sees the tick, so a restart cannot sign another version.
      this.emit('tick', { id: m.id, tick: b64(tick) }, m.seats);
    }, this.tickMs);
  }

  finish(m) {
    clearInterval(m.timer);
    m.done = true; // From here `follow` repeats the settlement until the chain has one.
    this.attempt(this.engine.sessionSettle(m.session));
  }

  save(m) { seal(this.file('matches', m.id), cat(...m.seats.map(u32), u32(m.lease), u32(m.deadline), blob(m.session), frames(m.ticks))); }

  /** Picks up the openings and matches a previous process left behind. */
  resume() {
    const saved = (kind) => fs.readdirSync(path.join(this.dir, kind)).filter((f) => ID.test(f)).map((id) => [id, unseal(this.file(kind, id))]);
    for (const [id, r] of saved('openings')) {
      const opening = r.blob();
      this.offers.set(id, { opening, map: r.blob(), tx: r.blob(), seats: parseOpening(opening).seats, sigs: [], ready: new Set() });
    }
    for (const [id, r] of saved('matches')) {
      const m = { id, seats: [r.u32(), r.u32()], lease: r.u32(), deadline: r.u32(), session: r.blob(), ticks: unframes(r.b.slice(r.at)), ready: new Set() };
      m.done = this.engine.sessionView(m.session).finished;
      this.matches.set(id, m);
      if (!m.done) m.wait = setTimeout(() => this.play(m), READY_MS);
    }
  }

  async route(req, res, url) {
    const [, head, arg] = url.pathname.split('/');
    if (FILES[url.pathname]) {
      const [file, type] = FILES[url.pathname];
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }).end(fs.readFileSync(path.join(WEB, file)));
      return undefined;
    }
    if (head === 'info') return { shell: this.shell, defaultGame: this.mapEntity, chain: hex(this.chain), epochMs: this.epochMs, tickMs: this.tickMs, peers: this.runtime.peers, hub: this.entity ?? null, epoch: epochNow(this.epochMs) };
    if (head === 'stream') {
      if (this.streams.size >= 256) return res.writeHead(503).end();
      const s = { who: Number(url.searchParams.get('who')), res, send: (event, data) => {
        // A slow reader reconnects and uses the journal and tick log to repair.
        if (res.destroyed || res.writableEnded || res.writableLength > 256 * 1024) {
          this.streams.delete(s);
          return res.destroy();
        }
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } };
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' }).write(': open\n\n');
      this.streams.add(s);
      // The player's last stream may have dropped before it carried this offer.
      for (const [id, o] of this.offers) if (!o.tx && o.seats.includes(s.who)) s.send('offer', { id, opening: b64(o.opening) });
      res.once('close', () => this.streams.delete(s));
      return undefined;
    }
    if (head === 'content' && req.method === 'PUT') return { id: this.store(await body(req)) };
    if (head === 'content') return this.load(arg);
    if (head === 'opening') {
      const match = this.matches.get(arg);
      // Only the public signed opening, never the queue or private storage.
      return match ? match.session.slice(0, 92) : this.offers.get(arg)?.opening ?? this.replays.get(arg)?.opening ?? null;
    }
    if (head === 'ticks') return frames((this.matches.get(arg)?.ticks ?? this.replays.get(arg)?.ticks ?? []).slice(Number(url.searchParams.get('from'))));
    if (req.method !== 'POST') return null;
    const m = JSON.parse(Buffer.from(await body(req)).toString());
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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const c = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const genesis = new Uint8Array(fs.readFileSync(c.genesis));
  const wasm = new Uint8Array(fs.readFileSync(c.wasm));
  const engine = await Engine.load(wasm, genesis);
  const hub = new Hub({ engine, genesis, dir: c.dir, peers: c.peers, tickMs: c.tickMs, seed: new Uint8Array(fs.readFileSync(c.seed)), map: new Uint8Array(fs.readFileSync(c.map)) });
  await serve({ port: c.port, runtime: hub.runtime, genesis, wasm, routes: (...a) => hub.route(...a) });
  hub.start();
  console.log(`hub listening on ${c.port}`);
}
