// Rooms. Transactions, digests and commitments are rebuilt here with node:crypto from the layouts
// in docs/rooms.md, and the race is written again as plain objects. Neither shares code with Blood.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DELEGATED, Reader, Refused, Scope, Tx, blob, cat, hex, list, name16, parseCertified, same, u8, u32 } from '../web/world.mjs';
import { MAX_LOG, ROOM_CLOSED, ROOM_LIVE, RoomClient, RoomMsg, RoomTx, Rooms, course, parseTerms, raceView, seedSigner, walletSigner } from '../web/rooms.mjs';
import * as ref from './ref.mjs';
import { engine, solo } from './solo.mjs';

const why = (w) => (e) => e instanceof Refused && (e.why === w || assert.fail(`refused with ${e.why}, not ${w}`));
const ROWS = ['SS...F', 'SS#..F', 'SS....', 'SS#...', '......'];
const COURSE = course(ROWS, 60);
const NAMES = { 1: 'hub', 2: 'a', 3: 'b', 4: 'c', 5: 'd', 6: 'e' };
const seed = (account) => ref.seedOf(NAMES[account]);

/** Hub 1 and players 2 to 6. `later(n)` makes n more blocks: an idle chain makes none. */
function town() {
  const c = solo();
  for (const [e, n] of Object.entries(NAMES)) if (e > 1) c.send(c.tx(n, Tx.JOIN, 0, name16(`p${n}`)));
  c.advance(4);
  let nonce = 1;
  const later = (n) => { while (n--) { c.send(c.tx('hub', Tx.WALK, nonce, u8(nonce++ % 2 ? 4 : 3))); c.advance(1); } c.advance(4); };
  return Object.assign(c, { later, rooms: new Rooms(engine, c.chain), final: () => c.view().final });
}

// The documented bytes.
const terms = (t) => cat(t.chain, u32(t.room ?? 0), t.id ?? new Uint8Array(32), u32(t.epoch ?? 1), u32(t.seq ?? 0), u32(t.parent ?? 0), u32(t.operator),
  list(t.members.map(u32)), t.game, t.commit, u32(t.term ?? 200), u32(t.validUntil));
const termsDigest = (bytes) => ref.h('wc/room-terms', bytes);
const checkDigest = (id, epoch, seq, commit, last) => ref.h('wc/room-check', id, u32(epoch), u32(seq), commit, u8(last));
const commitOf = (salt, epoch, seq, state) => ref.h('wc/room-state', salt, u32(epoch), u32(seq), blob(state));
const witness = (kind, body) => cat(u8(kind), new Uint8Array(36), blob(body), new Uint8Array(64));
const consent = (account, digest, serial = 0) => cat(u32(serial), ref.sign(seed(account), digest));
const checkTx = (room, epoch, seq, commit, last, sigs) => witness(33, cat(u32(room), u32(epoch), u32(seq), commit, u8(last), ...sigs));

/** The race, again. */
class Race {
  constructor(members, rows = ROWS, limit = 60) {
    Object.assign(this, { rows, limit, w: rows[0].length, tick: 0, runners: [] });
    this.seat(members);
  }
  tile(i) { return this.rows[Math.floor(i / this.w)][i % this.w]; }
  seat(members) {
    const kept = this.runners.filter((r) => members.includes(r.account));
    for (const account of members) {
      if (kept.some((r) => r.account === account)) continue;
      let at = 0;
      while (this.tile(at) !== 'S' || kept.some((r) => !r.place && r.at === at)) at++;
      kept.push({ account, at, place: 0 });
    }
    this.runners = kept.sort((a, b) => a.account - b.account);
  }
  step(dirs) {
    const delta = { 0: [0, 0], 1: [0, -1], 2: [0, 1], 3: [-1, 0], 4: [1, 0] };
    const want = new Map();
    for (const r of this.runners.filter((r) => !r.place)) {
      const [dx, dy] = delta[dirs[r.account] ?? 0];
      const x = r.at % this.w + dx, y = Math.floor(r.at / this.w) + dy;
      const to = y * this.w + x;
      want.set(r, x < 0 || x >= this.w || y < 0 || y >= this.rows.length || this.tile(to) === '#' ? r.at : to);
    }
    // Movers whose target someone else also ends on, or whose target's owner is coming here.
    for (let bad; (bad = [...want].filter(([r, to]) => to !== r.at && [...want].some(([o, t]) => o !== r && (t === to || o.at === to && t === r.at)))).length;) for (const [r] of bad) want.set(r, r.at);
    const place = 1 + Math.max(...this.runners.map((r) => r.place));
    for (const [r, to] of want) { r.at = to; if (this.tile(to) === 'F') r.place = place; }
    this.tick++;
  }
  get done() { return this.tick >= this.limit || this.runners.every((r) => r.place); }
  get bytes() { return cat(u32(this.tick), list(this.runners.map((r) => cat(u32(r.account), u32(r.at), u32(r.place))))); }
}

class Store {
  constructor() { this.map = new Map(); this.puts = 0; }
  async get(k) { return structuredClone(this.map.get(k)); }
  async put(k, v) { this.puts++; this.map.set(k, structuredClone(v)); }
}

/** A network between clients. `chaos` drops, repeats and reorders. */
class Net {
  constructor(chaos = null) { Object.assign(this, { chaos, clients: new Map(), queue: [], errors: [] }); }
  send(from) {
    return async (message, to) => {
      for (const [who, c] of this.clients) if (who !== from && (to === 'all' || c.operates)) this.queue.push([who, message]);
    };
  }
  async settle() {
    while (this.queue.length) {
      const at = this.chaos ? this.chaos(this.queue.length) : 0;
      const [[who, message]] = this.queue.splice(at, 1);
      if (this.chaos && this.chaos(5) === 0) continue;
      if (this.chaos && this.chaos(6) === 0) this.queue.push([who, message]);
      await this.clients.get(who)?.receive(message).catch((e) => this.errors.push(e));
    }
  }
  /** Runs until everyone holds the same agreed state, resending what was lost. */
  async agree() {
    for (let i = 0; i < 200; i++) {
      await this.settle();
      const all = [...this.clients.values()];
      if (all.every((c) => c.view.agreed && c.view.seq === all[0].view.seq)) return;
      for (const c of all) await c.resend();
    }
    assert.fail('the members never agreed');
  }
}

const signers = new Map();
for (const e of Object.keys(NAMES)) signers.set(Number(e), await seedSigner(seed(e)));

/** Opens a room through the SDK and gives every party a client. */
async function open(c, { members = [2, 3, 4], operator = 1, content = COURSE, net = new Net(), rules = null, ...rest } = {}) {
  const offer = c.rooms.draft(c.final(), { operator, members, content, ...rest });
  const parties = [...new Set([...members, operator])];
  const consents = await Promise.all(parties.map((p) => c.rooms.consent(c.final(), offer, signers.get(p), { resumed: Boolean(rest.from) })));
  c.send(c.rooms.termsTx(offer.terms, consents));
  c.advance(4);
  const room = c.rooms.find(c.final(), offer.terms);
  await enter(c, net, room, offer, parties, rules);
  return { room, offer, net };
}

async function enter(c, net, room, offer, parties, rules = null) {
  for (const p of parties) {
    const options = { rooms: c.rooms, signer: signers.get(p), store: new Store(), send: net.send(p), rules };
    net.clients.set(p, await RoomClient.start(options, c.final(), room, offer));
  }
}

test('an outside signer builds every room transaction from the documented bytes', () => {
  const c = town(), final = c.final;
  const game = ref.h('wc/bytes', COURSE);
  const race = new Race([2, 3, 4]), salt = ref.seedOf('salt');
  const t = terms({ chain: c.chain, operator: 1, members: [2, 3, 4], game, commit: commitOf(salt, 1, 0, race.bytes), validUntil: 40 });
  const id = termsDigest(t);
  c.send(witness(32, cat(t, ...[2, 3, 4, 1].map((p) => consent(p, id)))));
  c.advance(4);
  const [room] = c.rooms.list(final());
  assert.deepEqual([room.id, room.game, room.epoch, room.seq, room.operator, room.status], [id, game, 1, 0, 1, ROOM_LIVE]);
  assert.deepEqual(room.members, [2, 3, 4].map((account) => ({ account, key: ref.publicKey(seed(account)) })));
  // The module opens the same commitment and drafts the same bytes.
  assert.deepEqual(parseTerms(t).members, [2, 3, 4]);
  let s = engine.call(113, blob(final()), u32(room.entity), blob(COURSE), salt, blob(race.bytes));

  race.step({ 2: 4 });
  const c1 = commitOf(salt, 1, 1, race.bytes);
  const check = checkDigest(id, 1, 1, c1, 0);
  c.send(checkTx(room.entity, 1, 1, c1, 0, [2, 3, 4].map((p) => ref.sign(seed(p), check))));
  c.advance(4);
  assert.deepEqual(c.rooms.get(final(), room.entity).commit, c1);

  // Member 5 replaces 3, and member 2 takes over from the hub.
  race.seat([2, 4, 5]);
  const salt2 = ref.seedOf('salt 2');
  const next = terms({ chain: c.chain, room: room.entity, id, epoch: 2, seq: 1, operator: 2, members: [2, 4, 5], game, commit: commitOf(salt2, 2, 1, race.bytes), validUntil: 60 });
  c.send(witness(32, cat(next, ...[2, 3, 4, 5].map((p) => consent(p, termsDigest(next))))));
  c.advance(4);
  const turned = c.rooms.get(final(), room.entity);
  assert.deepEqual([turned.id, turned.epoch, turned.operatorKey, turned.members.map((m) => m.account)], [id, 2, ref.publicKey(seed(2)), [2, 4, 5]]);
  s = engine.call(113, blob(final()), u32(room.entity), blob(COURSE), salt2, blob(race.bytes));
  assert.ok(s.length);
  assert.throws(() => engine.call(113, blob(final()), u32(room.entity), blob(COURSE), salt, blob(race.bytes)), why('Diverged'));

  const end = commitOf(salt2, 2, 1, race.bytes);
  c.send(checkTx(room.entity, 2, 1, end, 1, [2, 4, 5].map((p) => ref.sign(seed(p), checkDigest(id, 2, 1, end, 1)))));
  c.advance(4);
  assert.equal(c.rooms.get(final(), room.entity).status, ROOM_CLOSED);

  // Every block's roots, recomputed from bytes, with only the declared systems writing.
  let parent = engine.nodeView(engine.nodeNew(c.genesis)).final;
  const wrote = new Set();
  for (const cert of c.certs) {
    const b = parseCertified(cert), events = engine.blockEvents(parent, b.bytes);
    const w = ref.decodeWorldIndependent(parent);
    for (const e of events) {
      const sys = ref.SYS_BY_ID.get(e.system);
      if (e.type === 31 || [22, 23, 24].includes(e.system)) wrote.add(sys.name);
      if (!e.type) { assert.ok(sys.spawns); if (e.data) { w.live.push(e.entity); w.next = e.entity + 1; } else w.live = w.live.filter((x) => x !== e.entity); continue; }
      assert.ok(sys.writes.includes(e.type));
      if (e.data) w.tables.get(e.type).set(e.entity, e.data); else w.tables.get(e.type).delete(e.entity);
    }
    parent = cat(u32(w.next), list(w.live.map(u32)), ...[...w.tables].map(([type, rows]) => cat(ref.u16(type), list([...rows].sort(([a], [b]) => a - b).map(([e, d]) => cat(u32(e), d))))));
    assert.deepEqual(ref.roots(parent).state, b.state);
  }
  assert.deepEqual([...wrote].sort(), ['checkpoint', 'convene']);
  assert.deepEqual(parent, final());
});

test('random races over a bad network match an independent model, through joins, exits and handoffs', async () => {
  for (const n of [1, 2, 3]) {
    const roll = ref.rng(n), c = town(), net = new Net(ref.rng(n + 50));
    let { room } = await open(c, { net });
    let members = [2, 3, 4], epoch = 1;
    const model = new Race(members);
    for (let i = 0; i < 24 && !model.done; i++) {
      const dirs = {};
      const op = [...net.clients.values()].find((x) => x.operates);
      for (const m of members) {
        const d = roll(5);
        if (roll(4) === 0) continue;
        await net.clients.get(m).play(u8(d));
      }
      await net.settle();
      for (const x of op.view.inputs) dirs[x.account] = x.data[0]; // Only what arrived counts.
      await op.round();
      model.step(dirs);
      await net.agree();
      for (const x of net.clients.values()) assert.deepEqual(x.view.state, model.bytes, `race ${n}, step ${i}`);
      if (i % 8 === 7) {
        // Any member can record it.
        c.send(net.clients.get(members[roll(members.length)]).checkTx());
        c.later(1);
        assert.deepEqual(c.rooms.get(c.final(), room).commit, op.view.commit);
        for (const x of net.clients.values()) await x.sync(c.final());

        const pool = [2, 3, 4, 5, 6].filter((x) => x === members[0] || roll(3) > 0);
        const next = pool.length < 2 ? [2, 3] : pool, operator = next[roll(next.length)];
        const offer = op.offerTurn(c.final(), { members: next, operator });
        const consents = [];
        for (const m of members) consents.push(await net.clients.get(m).consentTurn(c.final(), next.includes(m) || m === operator ? offer : { terms: offer.terms }));
        for (const m of next.filter((m) => !members.includes(m))) consents.push(await c.rooms.consent(c.final(), offer, signers.get(m), { resumed: true }));
        c.send(c.rooms.termsTx(offer.terms, consents));
        c.later(1);
        members = next;
        model.seat(next);
        assert.equal(c.rooms.get(c.final(), room).epoch, ++epoch);
        for (const x of net.clients.values()) await assert.rejects(x.sync(c.final()), why('StaleOpen'));
        net.clients.clear();
        net.queue = [];
        await enter(c, net, room, offer, next);
      }
    }
    for (const x of net.clients.values()) if (x.seat >= 0) await x.finish();
    for (let i = 0; i < 100 && ![...net.clients.values()].every((x) => x.view.closed); i++) { await net.settle(); for (const x of net.clients.values()) await x.resend(); }
    c.send(net.clients.get(members[0]).checkTx());
    c.later(1);
    const end = c.rooms.get(c.final(), room);
    assert.equal(end.status, ROOM_CLOSED);
    const v = net.clients.get(members[0]).view;
    assert.deepEqual([end.seq, end.commit], [v.seq, v.commit]);
    assert.deepEqual(raceView(COURSE, v.state).runners.map((r) => r.account), members);
    assert.deepEqual(net.errors, []);
  }
});

test('a client that crashes at any write resumes and never signs two results for one step', async () => {
  const c = town(), net = new Net();
  const { room } = await open(c, { members: [2, 3], operator: 3, net });
  const seen = new Map();
  const watch = (send) => async (m, to) => {
    // One ack per epoch, step, seat and kind, whatever happened in between.
    if (m[0] === RoomMsg.ACK) { const k = hex(m.subarray(0, 11)); assert.equal(seen.get(k) ?? hex(m), hex(m)); seen.set(k, hex(m)); }
    return send(m, to);
  };
  for (const [who, x] of net.clients) x.send = watch(net.send(who));
  const revive = async (who) => {
    const old = net.clients.get(who);
    const next = await RoomClient.load({ rooms: c.rooms, signer: old.signer, store: old.store, send: old.send }, room);
    assert.deepEqual(next.view, old.view);
    net.clients.set(who, next);
  };
  for (let i = 0; i < 8; i++) {
    const [a, b] = [2, 3];
    await net.clients.get(a).play(u8(i % 5));
    if (i % 2) net.queue.length = 0; // The crash also loses what was in flight.
    await revive(a);
    await net.clients.get(a).resend();
    await net.settle();
    await net.clients.get(b).round();
    if (i % 3 === 0) net.queue.length = 0;
    await revive(b);
    await net.agree();
    // A write that fails leaves the client where it was, with nothing sent.
    const x = net.clients.get(a), put = x.store.put, before = x.view, waiting = net.queue.length;
    x.store.put = async () => { throw new Error('disk full'); };
    await assert.rejects(x.play(u8(1)), /disk full/);
    x.store.put = put;
    assert.deepEqual(x.view, before);
    assert.equal(net.queue.length, waiting);
  }
  assert.equal(net.clients.get(2).view.seq, 8);
});

// A shared pot: each input adds its bytes. State is a round count, then a total per account.
const POT = {
  step: (state, inputs, { accounts }) => {
    const r = new Reader(state), round = r.u32(), totals = new Map(r.many((r) => [r.u32(), r.u32()]));
    for (const x of inputs) totals.set(x.account, totals.get(x.account) + x.data.reduce((a, b) => a + b, 0));
    return cat(u32(round + 1), list(accounts.map((a) => cat(u32(a), u32(totals.get(a))))));
  },
  rebase: (state, from, to) => {
    const r = new Reader(state), round = r.u32(), totals = new Map(r.many((r) => [r.u32(), r.u32()]));
    return cat(u32(round), list(to.map((a) => cat(u32(a), u32(totals.get(a) ?? 0)))));
  },
};

test('rules the host runs are held to the same signatures', async () => {
  const rules = POT;
  const c = town(), content = new TextEncoder().encode('POT1'), from = cat(u32(0), list([2, 3].map((a) => cat(u32(a), u32(0)))));
  assert.throws(() => c.rooms.draft(c.final(), { operator: 2, members: [2, 3], content }), why('BadContent'));
  const { net, room } = await open(c, { members: [2, 3], operator: 2, content, from, rules });
  const [a, b] = [net.clients.get(2), net.clients.get(3)];
  await b.play(Uint8Array.of(5, 6, 7));
  await net.settle();
  await a.round();
  await net.agree();
  assert.deepEqual(b.view.state, cat(u32(1), list([cat(u32(2), u32(0)), cat(u32(3), u32(18))])));
  c.send(b.checkTx());
  c.advance(4);
  assert.deepEqual(c.rooms.get(c.final(), room).commit, a.view.commit);

  // An operator whose rules differ convinces nobody.
  a.rules = { ...rules, step: (...x) => { const s = rules.step(...x); s[12] = 99; return s; } };
  await a.round();
  await net.settle();
  assert.equal(net.errors.at(-1).why, 'Diverged');
  assert.equal(b.view.seq, 1);
  await assert.rejects(a.round(), why('NotFinished'));
});

test('a child room lives inside its parent, and a turn that keeps everyone cancels another', async () => {
  const c = town();
  const { room, net } = await open(c, { members: [2, 3, 4], operator: 2 });
  const heat = await open(c, { members: [2, 3], operator: 2, parent: room });
  assert.equal(c.rooms.get(c.final(), heat.room).parent, room);
  assert.throws(() => c.rooms.draft(c.final(), { operator: 2, members: [2, 5], content: COURSE, parent: room }), why('NotMine'));

  // Three sign a change that the fourth party never signs. Play is on hold for those who did.
  const op = net.clients.get(2);
  const lost = op.offerTurn(c.final(), { members: [2, 3, 4, 5] });
  for (const p of [2, 3, 4]) await net.clients.get(p).consentTurn(c.final(), lost);
  await assert.rejects(op.round(), why('Forbidden'));
  const same = op.offerTurn(c.final());
  const consents = [];
  for (const p of [2, 3, 4]) consents.push(await net.clients.get(p).consentTurn(c.final(), same));
  c.send(c.rooms.termsTx(same.terms, consents));
  c.advance(4);
  const late = [...await Promise.all([2, 3, 4].map(async (p, index) => ({ index, serial: 0, sig: ref.sign(seed(p), termsDigest(lost.terms)) }))),
    { index: 3, serial: 0, sig: ref.sign(seed(5), termsDigest(lost.terms)) }];
  assert.throws(() => c.send(c.rooms.termsTx(lost.terms, late)), why('StaleOpen'));
  net.clients.clear();
  await enter(c, net, room, same, [2, 3, 4]);
  await net.clients.get(2).round();
  await net.agree();
  assert.equal(net.clients.get(4).view.seq, 1);
});

test('a wallet access key takes a place, and the root signs for it after a revocation', async () => {
  const c = town(), pair = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
  const key = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const store = new Store();
  await store.put('access', { key, secret: pair.privateKey, until: Date.now() + 60000, generation: crypto.getRandomValues(new Uint8Array(32)) });
  const access = await walletSigner(store), root = ref.publicKey(seed(2));
  const proof = await access.sign(engine.enrollDigest(c.chain, root, key));
  const grant = (scopes) => engine.authorizeBody(c.final(), key, { scopes, blocks: 500, credits: 0, actions: 3 }, proof);
  c.send(c.tx('a', Tx.AUTHORIZE, 1, grant(Scope.WALK)));
  c.advance(4);
  const offer = c.rooms.draft(c.final(), { operator: 3, members: [2, 3], content: COURSE });
  await assert.rejects(c.rooms.consent(c.final(), offer, access), why('Forbidden')); // No play scope.
  c.send(c.tx('a', Tx.REVOKE, 2, u32(1)));
  c.send(c.tx('a', Tx.AUTHORIZE, 3, grant(Scope.PLAY)));
  c.advance(4);
  const consents = [await c.rooms.consent(c.final(), offer, access), await c.rooms.consent(c.final(), offer, signers.get(3))];
  assert.equal(consents[0].serial, 3);
  const tx = c.rooms.termsTx(offer.terms, consents);
  assert.equal(tx[0], RoomTx.TERMS_BY_ACCESS_KEY);
  c.send(tx);
  c.advance(4);
  assert.equal(engine.lobby(c.final()).grants[0].actions, 2);
  c.send(c.tx('a', Tx.REVOKE, 4, u32(0)));
  c.advance(4);
  const x = c.rooms.list(c.final())[0];
  assert.deepEqual(x.members[0].key, key);
  const commit = ref.seedOf('any'), d = checkDigest(x.id, 1, 3, commit, 0), b = ref.sign(seed(3), d);
  c.send(checkTx(x.entity, 1, 3, commit, 0, [ref.sign(seed(2), d), b]));
  c.advance(4);
  assert.equal(c.rooms.get(c.final(), x.entity).seq, 3);
  assert.equal(c.rooms.get(c.final(), x.entity).deadline, x.deadline);

});

test('an offer that hides a head start, wrong content or another state is not signed', async () => {
  const c = town(), offer = c.rooms.draft(c.final(), { operator: 2, members: [2, 3], content: COURSE });
  const ahead = new Race([2, 3]);
  ahead.step({ 2: 4 }); ahead.step({ 2: 2, 3: 4 }); ahead.step({ 3: 4 });
  const head = c.rooms.draft(c.final(), { operator: 2, members: [2, 3], content: COURSE, from: ahead.bytes });
  await assert.rejects(c.rooms.consent(c.final(), head, signers.get(3)), why('Diverged'));
  assert.ok(await c.rooms.consent(c.final(), head, signers.get(3), { resumed: true }));
  await assert.rejects(c.rooms.consent(c.final(), { ...offer, state: ahead.bytes }, signers.get(3)), why('Diverged'));
  await assert.rejects(c.rooms.consent(c.final(), { ...offer, content: course(ROWS, 61) }, signers.get(3)), why('BadContent'));
  await assert.rejects(c.rooms.consent(c.final(), offer, signers.get(4)), why('NotMine'));
  for (const rows of [['SSSS', 'SSS'], ['SSSS', 'SS?F']]) assert.throws(() => course(rows), RangeError);
  assert.throws(() => c.rooms.checkContent(course(['SSSS', 'SSS.', '....', '...F'])), why('BadMap'));
});

test('every truncated or altered room transaction and message is refused cleanly', async () => {
  const c = town();
  const offer = c.rooms.draft(c.final(), { operator: 2, members: [2, 3], content: COURSE });
  const consents = await Promise.all([2, 3].map((p) => c.rooms.consent(c.final(), offer, signers.get(p))));
  const { room, net } = await open(c, { members: [2, 3], operator: 2 });
  await net.clients.get(3).play(u8(4));
  await net.settle();
  await net.clients.get(2).round();
  const step = net.queue.find(([, m]) => m[0] === RoomMsg.STEP)[1];
  const target = net.clients.get(3).session;
  await net.agree();
  const clean = (e) => e instanceof Refused && e.why !== 'Trap';
  const receive = (m) => engine.call(118, blob(target), blob(m), u32(0));
  assert.ok(receive(step).length);
  for (const [bytes, take] of [[c.rooms.termsTx(offer.terms, consents), c.send], [net.clients.get(3).checkTx(), c.send], [step, receive]]) {
    for (let i = 0; i < bytes.length; i++) {
      assert.throws(() => take(bytes.subarray(0, i)), clean, `cut at ${i}`);
      const bent = bytes.slice();
      bent[i] ^= 1;
      assert.throws(() => take(bent), clean, `bit flip at ${i}`);
    }
  }
  // The originals still work, and no room touched a credit, a score or a bond.
  const before = engine.lobby(c.final());
  c.send(net.clients.get(3).checkTx());
  c.advance(4);
  assert.equal(c.rooms.get(c.final(), room).seq, 1);
  const after = engine.lobby(c.final());
  assert.deepEqual(after.players, before.players);
  assert.equal(DELEGATED | RoomTx.TERMS, RoomTx.TERMS_BY_ACCESS_KEY);
  assert.ok(same(after.players[0].key, ref.publicKey(ref.seedOf('hub'))));
});

/** Runs the terminal example from the checkout whose test directory holds `base`. */
const raceExample = (base) => execFileSync(process.execPath, [fileURLToPath(new URL('../docs/examples/grid-race.mjs', base)), '--auto'], { encoding: 'utf8', timeout: 30_000 });

test('the terminal example plays a race to a closed room', () => {
  const out = raceExample(import.meta.url);
  assert.match(out, /1\. (ann|bob|cat|dan)/);
  assert.match(out, /closed on chain at step \d+/);
});

test('the terminal example runs from a checkout whose path needs URL escapes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'world chaîn '));
  try {
    const examples = path.join(dir, 'docs', 'examples');
    fs.mkdirSync(examples, { recursive: true });
    fs.writeFileSync(path.join(examples, 'grid-race.mjs'), 'console.log(process.argv[2]);\n');
    assert.equal(raceExample(pathToFileURL(path.join(dir, 'test', 'rooms.test.mjs'))), '--auto\n');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('room drafts require a canonical roster and even short terms outlive their opening', () => {
  const c = town(), make = (members, term) => c.rooms.draft(c.final(), { operator: 2, members, content: COURSE, term });
  assert.throws(() => make([2], 50), why('NoPlayer'));
  assert.throws(() => make([2, 3, 2], 50), why('Unsorted'));
  assert.throws(() => make([2, 3], 1), why('OutOfBounds'));
  const t = parseTerms(make([3, 2], 5).terms);
  assert.deepEqual(t.members, [2, 3]);
  assert.equal(t.validUntil, engine.lobby(c.final()).height + 4);
});

// The saved stream. A save is an anchor and the messages accepted since. Everything else is derived.
const never = (what) => async () => assert.fail(`replay must not ${what}`);
const bytesOf = (log) => log.reduce((n, m) => n + m.length, 0);
/** Loads `saved` with no signer, network or writable store. */
const replay = (c, room, saved, rules = null) => RoomClient.load({
  rooms: c.rooms, rules, send: never('send'), store: { get: async () => structuredClone(saved), put: never('write') },
  signer: { get key() { assert.fail('replay must not need a key'); }, sign: never('sign') },
}, room);
async function assertReplays(c, room, x) {
  const saved = await x.store.get(`room:${room}`), y = await replay(c, room, saved, x.rules);
  assert.deepEqual(Object.keys(saved).sort(), ['anchor', 'head', 'log', 'sent']);
  for (const k of ['session', 'view', 'anchor', 'log', 'sent']) assert.deepEqual(y[k], x[k], k);
  return saved;
}

test('a save replays to the same bytes after every step, lost message, jump, sync and hold', async () => {
  const c = town(), roll = ref.rng(9), net = new Net(ref.rng(10));
  const { room } = await open(c, { net });
  const all = [...net.clients.values()], op = net.clients.get(1), model = new Race([2, 3, 4]);
  const everyone = () => Promise.all(all.map((x) => assertReplays(c, room, x)));
  let jumps = 0;
  for (let i = 0; i < 12; i++) {
    for (const m of [2, 3, 4]) if (roll(4)) await net.clients.get(m).play(u8(roll(5)));
    await net.settle();
    await everyone();
    const dirs = Object.fromEntries(op.view.inputs.map((x) => [x.account, x.data[0]]));
    await op.round();
    model.step(dirs);
    await everyone(); // The operator is now one step ahead of the others.
    await net.agree();
    for (const saved of await everyone()) jumps += saved.log.some((m) => m[0] === RoomMsg.PROOF);
    assert.deepEqual((await replay(c, room, await op.store.get(`room:${room}`))).view.state, model.bytes);
  }
  assert.ok(jumps);
  // Nothing has moved the anchor, so all twelve steps came from the log.
  assert.equal(op.log.filter((m) => m[0] === RoomMsg.STEP).length, 12);
  const recovered = await replay(c, room, await op.store.get(`room:${room}`));
  assert.deepEqual(recovered.checkTx(), op.checkTx());
  assert.deepEqual((await replay(c, room, { session: op.anchor, sent: [] })).view.seq, 0);

  // A read of the chain that shows nothing new leaves the log. One that does moves the anchor.
  const kept = op.log.length;
  await op.sync(c.final());
  assert.equal(op.log.length, kept);
  c.send(op.checkTx());
  c.later(1);
  for (const x of all) await x.sync(c.final());
  assert.ok(all.every((x) => x.log.length === 0 && x.view.room.seq === 12));
  await everyone();
  const offer = op.offerTurn(c.final(), { members: [2, 3] });
  await net.clients.get(2).consentTurn(c.final(), offer);
  const held = await assertReplays(c, room, net.clients.get(2));
  assert.ok((await replay(c, room, held)).view.hold > 0);
});

test('an altered, missing or reordered event is refused, and so is an altered anchor', async () => {
  const c = town(), { room, net } = await open(c, { members: [2, 3], operator: 2 });
  const [a, b] = [net.clients.get(2), net.clients.get(3)];
  for (const d of [4, 2]) {
    await b.play(u8(d));
    await net.settle();
    await a.round();
    await net.agree();
  }
  await b.play(u8(1));
  const saved = await assertReplays(c, room, a);
  const kinds = saved.log.map((m) => m[0]);
  assert.deepEqual(kinds, [RoomMsg.INPUT, RoomMsg.STEP, RoomMsg.ACK, RoomMsg.ACK, RoomMsg.INPUT, RoomMsg.STEP, RoomMsg.ACK, RoomMsg.ACK]);
  const refused = (log, note) => assert.rejects(replay(c, room, { ...saved, log }), (e) => e instanceof Refused && e.why !== 'Trap', note);
  for (const [i, m] of saved.log.entries()) for (let j = 0; j < m.length; j++) {
    const bent = m.slice();
    bent[j] ^= 1;
    await refused(saved.log.with(i, bent), `event ${i}, byte ${j}`);
  }
  const swapped = (i) => saved.log.with(i, saved.log[i + 1]).with(i + 1, saved.log[i]);
  for (const i of [0, 1, 4, 5, 6]) await refused(swapped(i), `swap ${i}`);
  for (const i of [1, 2, 3, 5, 6, 7]) await refused(saved.log.toSpliced(i, 1), `drop ${i}`);
  await refused([...saved.log, saved.log[5]], 'a step twice');
  await refused(saved.log.slice(0, 5), 'the last step lost');
  // Even when two messages commute, the original event order must survive.
  for (const log of [swapped(2), swapped(3), saved.log.slice(1)]) await refused(log, 'changed order or lost input');

  // Anchors: one the chain vouches for, then one the members signed.
  for (const anchor of [saved.anchor, a.session]) {
    const y = await replay(c, room, { session: anchor, sent: [] });
    const at = Buffer.from(anchor).indexOf(Buffer.from(cat(u32(y.view.seq), blob(y.view.state)))) + 8;
    for (let i = 0; i < y.view.state.length; i++) {
      const bent = anchor.slice();
      bent[at + i] ^= 1;
      await assert.rejects(replay(c, room, { session: bent, sent: [] }), (e) => e instanceof Refused, `anchor byte ${i}`);
    }
  }
});

test('a write that fails keeps memory, disk and network on the same event', async () => {
  const c = town(), { room, net } = await open(c, { members: [2, 3], operator: 2 });
  const [a, b] = [net.clients.get(2), net.clients.get(3)];
  const fails = async (x, act) => {
    const put = x.store.put, disk = await x.store.get(`room:${room}`), waiting = net.queue.length;
    const was = { session: x.session, view: x.view, anchor: x.anchor, log: x.log, sent: x.sent };
    x.store.put = async () => { throw new Error('disk full'); };
    await assert.rejects(act(), /disk full/);
    x.store.put = put;
    for (const k of Object.keys(was)) assert.equal(x[k], was[k], k);
    assert.deepEqual(await x.store.get(`room:${room}`), disk);
    assert.equal(net.queue.length, waiting);
    await assertReplays(c, room, x);
    return act(); // The same call works once the disk does.
  };
  await fails(b, () => b.play(u8(4)));
  const [[, input]] = net.queue.splice(0);
  await fails(a, () => a.receive(input));
  await fails(a, () => a.round());
  const step = net.queue.find(([, m]) => m[0] === RoomMsg.STEP)[1];
  await fails(b, () => b.receive(step));
  await net.agree();
  c.send(a.checkTx());
  c.later(1);
  await fails(a, () => a.sync(c.final()));
  assert.equal(a.log.length, 0);
  const offer = a.offerTurn(c.final());
  await fails(b, () => b.consentTurn(c.final(), offer));
  await fails(a, () => a.finish());

  // The caller may reuse its buffer as soon as receive returns a promise.
  const again = await open(c, { members: [2, 3], operator: 2 });
  const [x, y] = [again.net.clients.get(2), again.net.clients.get(3)];
  await y.play(u8(4));
  const buffer = Buffer.from(again.net.queue.pop()[1]), took = x.receive(buffer);
  buffer.fill(0);
  assert.equal(await took, true);
  await assertReplays(c, again.room, x);
});

test('a save from before the log resumes, agreed or mid-step, and is rewritten as a stream', async () => {
  const c = town(), { room, net } = await open(c, { members: [2, 3], operator: 2 });
  const reopen = async () => {
    for (const [who, x] of net.clients) {
      await x.store.put(`room:${room}`, { session: x.session, sent: x.sent }); // What the last release wrote.
      const y = await RoomClient.load({ rooms: c.rooms, signer: x.signer, store: x.store, send: x.send }, room);
      assert.deepEqual([y.session, y.view, y.sent, y.log], [x.session, x.view, x.sent, []]);
      net.clients.set(who, y);
    }
  };
  await net.clients.get(3).play(u8(4));
  await net.settle();
  await reopen();
  await net.clients.get(2).round();
  await reopen(); // Two ahead of three, with nothing agreed yet.
  await net.agree();
  for (const x of net.clients.values()) assert.ok((await assertReplays(c, room, x)).log.length);
  assert.equal(net.clients.get(3).view.seq, 1);
});

test('repeats never enter the log, and a long game folds it only at agreed states', async () => {
  const c = town(), content = course(ROWS, 1000), { room, net } = await open(c, { members: [2, 3], operator: 2, content });
  const [a, b] = [net.clients.get(2), net.clients.get(3)];
  await b.play(u8(0));
  const input = net.queue[0][1];
  await net.settle();
  for (let i = 0; i < 50; i++) await a.receive(input);
  assert.equal(a.log.length, 1);

  let folds = 0, peak = 0, last = a.anchor;
  for (let i = 0; folds < 2; i++) {
    assert.ok(i < 400, 'the log never folded');
    const { anchor } = a;
    await a.round();
    assert.equal(a.anchor, anchor); // Not while the step is one operator's word.
    await net.agree();
    peak = Math.max(peak, bytesOf(a.log));
    await b.play(u8(0));
    await net.settle();
    if (a.anchor !== last) { folds++; last = a.anchor; await assertReplays(c, room, a); }
  }
  assert.ok(peak <= MAX_LOG);
  await assertReplays(c, room, a);
  await assertReplays(c, room, b);
});

test('replay runs the host\'s own rules again, and refuses if they have changed', async () => {
  const c = town(), content = new TextEncoder().encode('POT1'), from = cat(u32(0), list([2, 3].map((a) => cat(u32(a), u32(0)))));
  let ran = 0;
  const rules = { ...POT, step: (...x) => { ran++; return POT.step(...x); } };
  const { net, room } = await open(c, { members: [2, 3], operator: 2, content, from, rules });
  const [a, b] = [net.clients.get(2), net.clients.get(3)];
  for (let i = 1; i <= 5; i++) {
    await b.play(Uint8Array.of(i));
    await net.settle();
    await a.round();
    await net.agree();
  }
  ran = 0;
  const saved = await assertReplays(c, room, b);
  assert.equal(ran, 5);
  // Host code must never see a malformed step, or a valid step at the wrong tick.
  const steps = saved.log.filter(m => m[0] === RoomMsg.STEP);
  for (const [message, reason] of [
    [steps[0].slice(0, 42), 'Truncated'],
    [steps[0].slice().fill(255, 41, 45), 'TooLong'],
    [steps[0].slice().fill(0, -64), 'BadSignature'],
    [steps[1], 'BadTick'],
  ]) await assert.rejects(replay(c, room, { ...saved, log: [message] }, rules), why(reason));
  assert.equal(await b.receive(steps[0]), false);
  assert.equal(ran, 5);
  assert.equal(new Reader(b.view.state.subarray(20)).u32(), 15);
  const doubled = { ...POT, step: (state, inputs, view) => POT.step(state, [...inputs, ...inputs], view) };
  await assert.rejects(replay(c, room, saved, doubled), why('Diverged'));
});

test('a room cannot lose a pending event silently even when the game root is unchanged', async () => {
  const c = town(), { room, net } = await open(c);
  const client = net.clients.get(2), key = 'room:' + room;
  const { rooms, signer, store, send } = client;
  const before = client.view.commit;
  await client.play(u8(2));
  assert.deepEqual(client.view.commit, before);
  const saved = await store.get(key);
  assert.equal(saved.log.length, 1);
  for (const bad of [{ ...saved, log: [] }, { ...saved, sent: [] }, { ...saved, head: undefined }]) {
    await store.put(key, bad);
    await assert.rejects(RoomClient.load({ rooms, signer, store, send }, room), why('Diverged'));
  }
  await store.put(key, saved);
  const restored = await RoomClient.load({ rooms, signer, store, send }, room);
  assert.deepEqual(restored.session, client.session);
});

test('a failed signature after a durable roster hold leaves memory and replay on the same event', async () => {
  const c = town(), { room, net } = await open(c);
  const x = net.clients.get(2), before = x.store.puts;
  const offer = net.clients.get(1).offerTurn(c.final());
  x.signer = { key: x.signer.key, sign: async () => { throw new Refused('Locked'); } };
  await assert.rejects(x.consentTurn(c.final(), offer), why('Locked'));
  assert.equal(x.store.puts, before + 1);
  assert.ok(x.view.hold > 0);
  const stored = await x.store.get('room:' + room);
  assert.deepEqual((await replay(c, room, stored)).session, x.session);
});

test('a concurrent resend cannot publish a step whose durable write is still pending', async () => {
  const c = town(), { room, net } = await open(c, { members: [2, 3], operator: 2 });
  const op = net.clients.get(2), entered = Promise.withResolvers(), disk = Promise.withResolvers();
  const put = op.store.put;
  op.store.put = () => { entered.resolve(); return disk.promise; };
  const failed = assert.rejects(op.round(), /disk full/);
  await entered.promise;
  const retry = op.resend();
  disk.reject(new Error('disk full'));
  await Promise.all([failed, retry]);
  assert.deepEqual(net.queue, []);
  assert.equal(op.view.seq, 0);
  await assertReplays(c, room, op);
  op.store.put = put;
  await op.round();
  const committed = structuredClone(net.queue);
  assert.ok(committed.some(([, m]) => m[0] === RoomMsg.STEP));
  net.queue.length = 0;
  await op.resend();
  assert.deepEqual(net.queue, committed);
});

test('checkTx cannot reveal the last close signature before it is durable', async () => {
  const c = town(), { net } = await open(c, { members: [2, 3], operator: 2 });
  const op = net.clients.get(2), peer = net.clients.get(3);
  await peer.finish();
  await net.settle();
  const entered = Promise.withResolvers(), disk = Promise.withResolvers();
  op.store.put = () => { entered.resolve(); return disk.promise; };
  const failed = assert.rejects(op.finish(), /disk full/);
  await entered.promise;
  try { assert.throws(() => op.checkTx(), why('NotFinished')); }
  finally { disk.reject(new Error('disk full')); await failed; }
  assert.throws(() => op.checkTx(), why('NotFinished'));
});

test('signing failure while draining an early step rolls back and preserves it for retry', async () => {
  const c = town(), { net, room } = await open(c, { members: [2, 3], operator: 2 });
  const op = net.clients.get(2), peer = net.clients.get(3);
  const pop = (kind) => { const [,m] = net.queue.shift(); assert.equal(m[0], kind); return m; };
  await op.round();
  await peer.receive(pop(RoomMsg.STEP));
  await op.receive(pop(RoomMsg.ACK));
  const proof = pop(RoomMsg.PROOF);
  await op.round();
  const early = pop(RoomMsg.STEP);
  assert.equal(await peer.receive(early), false);
  const signer = peer.signer;
  peer.signer = { key: signer.key, sign: async () => { throw new Refused('Locked'); } };
  await assert.rejects(peer.receive(proof), why('Locked'));
  assert.equal(peer.view.seq, 1);
  await assertReplays(c, room, peer);
  peer.signer = signer;
  await peer.receive(proof);
  assert.equal(peer.view.seq, 2);
  await net.agree();
});

test('repeated input resends do not grow the committed outbox or the replay log', async () => {
  const c = town(), { room, net } = await open(c, { members: [2, 3], operator: 2 });
  const op = net.clients.get(2), peer = net.clients.get(3);
  for (let i = 0; i < 10; i++) await peer.play(u8(4));
  assert.equal(net.queue.length, 10);
  for (const [i, [, msg]] of net.queue.entries()) assert.equal(await op.receive(msg), i === 0);
  const record = await assertReplays(c, room, peer);
  assert.equal(record.sent.length, 1);
  assert.equal(record.log.length, 1);
  assert.equal(op.log.length, 1);
});
