// A game operator: follows the chain, pairs players, orders their actions and serves the page.
// Blood makes every rule decision here. This file owns timers, sockets and files.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine, Reader, Refused, Tx, b64, blob, cat, epochNow, frames, hex, parseGenesis, publishBody, same, txMessage, u32, unframes, unhex, LIVE } from '../web/world.mjs';
import { Runtime } from '../web/runtime.mjs';
import { ChainNode, writeAtomic } from './node.mjs';
import { body, serve } from './http.mjs';

const OFFER_MS = 15_000, READY_MS = 5_000;
const WEB = fileURLToPath(new URL('../web/', import.meta.url));
const FILES = { '/': ['index.html', 'text/html; charset=utf-8'], ...Object.fromEntries(['world', 'runtime', 'client', 'ui'].map((n) => [`/${n}.mjs`, [`${n}.mjs`, 'text/javascript; charset=utf-8']])) };

export class Hub {
  constructor({ engine, genesis, seed, dir, peers, map, tickMs = 100, bond = 500 }) {
    Object.assign(this, { engine, seed, dir, map, tickMs, bond, key: engine.public(seed), waiting: [], offers: new Map(), matches: new Map(), streams: new Set(), content: new Map() });
    this.node = new ChainNode({ engine, genesis, dir: path.join(dir, 'chain') });
    this.chain = this.node.view().chain;
    this.runtime = new Runtime({ node: this.node, epochMs: parseGenesis(genesis).epochMs, peers, follower: true, onChange: (out) => this.changed(out) });
    this.epochMs = parseGenesis(genesis).epochMs;
    this.store(map);
    fs.mkdirSync(path.join(dir, 'matches'), { recursive: true });
    this.resume();
  }

  start() { this.runtime.start(); this.setUp(); this.timer = setInterval(() => { this.setUp(); this.pairUp(); this.startMatches(); }, 250); }

  stop() {
    clearInterval(this.timer);
    this.runtime.stop();
    for (const m of this.matches.values()) clearInterval(m.timer);
    for (const s of this.streams) s.res.end();
    this.node.close();
  }

  lobby(which = 'final') { return this.engine.lobby(this.node.view()[which]); }
  me(lobby) { return lobby.players.find((p) => same(p.key, this.key)); }
  submit(tx) { return this.runtime.receive(txMessage(tx)); }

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

  store(bytes) { const id = hex(this.engine.contentDigest(bytes)); this.content.set(id, bytes); return id; }

  emit(event, data, only) {
    for (const s of this.streams) if (!only || only.includes(s.who)) s.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  changed(out) {
    for (const c of out.notarized) this.emit('cert', { cert: b64(c) });
  }

  pairUp() {
    const now = Date.now();
    for (const [id, o] of this.offers) {
      if (now - o.at < OFFER_MS) continue;
      this.offers.delete(id);
      if (!o.sent) o.seats.forEach((e, i) => { if (o.sigs[i] && !this.waiting.includes(e)) this.waiting.push(e); });
    }
    if (!this.ready || this.waiting.length < 2) return;
    let opening;
    try { opening = this.engine.pair(this.chain, this.node.view().final, this.entity, this.mapEntity, this.waiting); } catch (e) {
      if (e instanceof Refused) return; // Seated, no spare stake, or not final yet. Try again soon.
      throw e;
    }
    const r = new Reader(opening);
    r.take(36);
    const seats = [r.u32(), r.u32()];
    this.waiting = this.waiting.filter((e) => !seats.includes(e));
    const id = hex(this.engine.openId(opening));
    this.offers.set(id, { opening, seats, sigs: [null, null], ready: new Set(), at: now });
    this.emit('offer', { id, opening: b64(opening) }, seats);
  }

  sign(id, seat, sig) {
    const o = this.offers.get(id);
    if (!o || o.sent || !(seat in o.sigs)) return;
    const player = this.lobby().players.find((p) => p.entity === o.seats[seat]);
    this.engine.verify(player.key, unhex(id), sig);
    o.sigs[seat] = sig;
    if (!o.sigs.every(Boolean)) return;
    const mine = this.engine.openSign(this.seed, this.chain, this.node.view().final, o.opening, this.map);
    o.sent = true;
    this.submit(this.engine.witnessTx(Tx.OPEN, cat(o.opening, ...o.sigs, mine)));
  }

  /** Starts a match only when its lease is final, so no fork can take the seats back. */
  startMatches() {
    if (![...this.offers.values()].some((o) => o.sent)) return;
    const { final } = this.node.view();
    for (const l of this.engine.lobby(final).leases) {
      const id = hex(l.id), o = this.offers.get(id);
      if (!o || l.status !== LIVE) continue;
      this.offers.delete(id);
      const m = { id, seats: l.seats, session: this.engine.sessionNew(final, l.entity, o.opening, this.map), ticks: [], ready: o.ready };
      this.matches.set(id, m);
      this.save(m);
      if (m.ready.size === 2) this.play(m); else m.wait = setTimeout(() => this.play(m), READY_MS);
    }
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
    m.done = true;
    try { this.submit(this.engine.sessionSettle(m.session)); } catch (e) { if (!(e instanceof Refused)) throw e; }
  }

  save(m) { writeAtomic(path.join(this.dir, 'matches', m.id), cat(...m.seats.map(u32), blob(m.session), frames(m.ticks))); }

  /** Picks up matches a previous process left unfinished. */
  resume() {
    for (const id of fs.readdirSync(path.join(this.dir, 'matches')).filter((f) => /^[0-9a-f]{64}$/.test(f))) {
      const r = new Reader(new Uint8Array(fs.readFileSync(path.join(this.dir, 'matches', id))));
      const m = { id, seats: [r.u32(), r.u32()], session: r.blob(), ticks: unframes(r.b.slice(r.at)), ready: new Set() };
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
    if (head === 'info') return { chain: hex(this.chain), epochMs: this.epochMs, tickMs: this.tickMs, peers: this.runtime.peers, hub: this.entity ?? null, epoch: epochNow(this.epochMs) };
    if (head === 'stream') {
      const s = { res, who: Number(url.searchParams.get('who')) };
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'access-control-allow-origin': '*' }).write(': open\n\n');
      this.streams.add(s);
      req.on('close', () => this.streams.delete(s));
      return undefined;
    }
    if (head === 'content' && req.method === 'PUT') return { id: this.store(await body(req)) };
    if (head === 'content') return this.content.get(arg) ?? null;
    if (head === 'ticks') return frames((this.matches.get(arg)?.ticks ?? []).slice(Number(url.searchParams.get('from'))));
    if (req.method !== 'POST') return null;
    const m = JSON.parse(Buffer.from(await body(req)).toString());
    if (head === 'queue') { if (!this.waiting.includes(m.who)) this.waiting.push(m.who); return {}; }
    if (head === 'leave') { this.waiting = this.waiting.filter((e) => e !== m.who); return {}; }
    if (head === 'sign') { this.sign(m.id, m.seat, unhex(m.sig)); return {}; }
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
