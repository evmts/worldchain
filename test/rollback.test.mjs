import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { Client } from '../web/client.mjs';
import { Rollback } from '../web/rollback.mjs';
import { Refused, b64, frames, hex, unhex } from '../web/world.mjs';
import * as ref from './ref.mjs';
import { engine } from './solo.mjs';

const keys = ['seat-a', 'seat-b', 'operator'].map(ref.seedOf);
const opening = ref.opening({ chain: ref.seedOf('prediction') });
const id = engine.openId(opening);
const initial = () => ref.freshSession(opening, 5, keys.map(ref.publicKey), ref.MAP);
const match = seat => ({ seat, id: hex(id), session: initial(), ticks: [], map: ref.MAP, start: initial(), lease: 5 });
const refused = why => e => e instanceof Refused && e.why === why;

function next(session, pair) {
  const tick = engine.sessionView(session).tick;
  pair.forEach((action, seat) => {
    if (action) session = engine.sessionOffer(session, seat, tick, action, engine.sessionAct(keys[seat], session, seat, action));
  });
  return engine.sessionTick(keys[2], session);
}

function sign(rb, m, { request }) {
  if (!request) return null;
  const sig = engine.sessionAct(keys[m.seat], m.session, m.seat, request.action);
  return rb.signed(m, request, sig).send;
}
function input(rb, m, action) { return sign(rb, m, rb.input(m, action)); }
function adopt(rb, m, tick) {
  m.session = engine.sessionCommit(m.session, tick);
  return sign(rb, m, rb.confirm(m));
}

test('burst delivery to both seats agrees at every tick with independent replay and real settlement', () => {
  const random = ref.rng(812);
  const clients = [0, 1].map(seat => {
    const rb = new Rollback(engine, { window: seat ? 3 : 8 });
    const m = match(seat);
    rb.load(m);
    return { rb, m };
  });
  let hub = initial();
  const signed = [];
  for (let i = 0; i < 64; i++) {
    const out = next(hub, [random(5), random(5)]);
    hub = out.session;
    signed.push(out.tick);
  }
  const model = new ref.Game(id, ref.MAP);
  for (let at = 0; at < 64;) {
    const batch = Math.min(1 + random(7), 64 - at);
    for (const { rb, m } of clients) {
      for (let i = 0; i < batch + 2; i++) rb.advance(m);
      assert.ok(m.rollback.lead <= m.rollback.window);
      assert.equal(m.rollback.confirmed, at);
    }
    for (const tick of signed.slice(at, at + batch)) {
      model.step(tick[4] & 7, tick[5] & 7);
      at++;
      for (const { rb, m } of clients) {
        assert.equal(adopt(rb, m, tick), null);
        const v = rb.scrub(m, at);
        assert.deepEqual({ tick: v.tick, pawns: v.pawns, gems: v.gems }, model.view());
        assert.deepEqual(v.root, tick.slice(134, 166));
        const speculative = rb.timeline(m).filter(x => !x.confirmed).map(x => [x.a, x.b]);
        assert.deepEqual(m.shown, engine.sessionView(m.session, speculative));
      }
    }
  }
  for (const { rb, m } of clients) {
    assert.ok(m.rollback.rollbacks > 5 && m.rollback.replayed > m.rollback.rollbacks);
    assert.equal(m.rollback.maxDepth, m.rollback.window);
    assert.equal(m.rollback.lead, 0);
    assert.deepEqual(engine.sessionSettle(m.session), engine.sessionSettle(hub));
    const before = m.prediction.slice();
    rb.advance(m);
    assert.equal(input(rb, m, 1), null);
    for (const n of [0, 1, 13, 63, 64]) {
      const root = n ? signed[n - 1].slice(134, 166) : engine.sessionView(initial()).root;
      assert.deepEqual(rb.scrub(m, n).root, root);
    }
    assert.deepEqual(m.prediction, before);
    assert.throws(() => rb.scrub(m, 65), refused('BadTick'));
  }
});

test('ordered drafts survive reload, bind only verified heads and preserve a late signed move', () => {
  const rb = new Rollback(engine, { window: 4 });
  const m = match(0);
  rb.load(m);
  const first = input(rb, m, 4);
  for (const a of [2, 3, 1, 4]) assert.equal(input(rb, m, a), null);
  assert.deepEqual([m.rollback.queued, m.sent.length, m.rollback.dropped], [3, 1, 1]);
  assert.deepEqual(rb.timeline(m).map(x => [x.a, x.b]), [[4, 0], [2, 0], [3, 0], [1, 0]]);
  assert.ok(ref.verify(ref.publicKey(keys[0]), ref.inputDigest(id, 0, id, 4), first.sig));
  const restored = structuredClone(m);
  rb.load(restored);
  assert.deepEqual(restored, m);
  const wrong = { ...m, seat: 1 };
  assert.throws(() => rb.load(wrong), refused('BadLog'));
  let head = id;
  let hub = initial();
  for (let i = 0; i < 6; i++) {
    // Hold the first two signatures until the hub has advanced two ticks.
    if (i === 2) {
      for (const o of restored.sent) hub = engine.sessionOffer(hub, 0, o.base, o.action, o.sig);
    }
    const { session, tick } = next(hub, [0, i === 0 ? 3 : 0]);
    hub = session;
    head = ref.tickDigest(id, i, head, tick[4], tick[5], tick.slice(134, 166));
    const send = adopt(rb, restored, tick);
    if (i < 3) {
      assert.equal(send.base, i + 1);
      assert.ok(ref.verify(ref.publicKey(keys[0]), ref.inputDigest(id, i + 1, head, send.action), send.sig));
      if (i >= 2) hub = engine.sessionOffer(hub, 0, send.base, send.action, send.sig);
    } else assert.equal(send, null);
    if (i >= 2) assert.equal(tick[4] >> 3, 2);
  }
  assert.deepEqual(restored.sent, []);
  assert.equal(restored.rollback.dropped, 1);
  assert.deepEqual(rb.timeline(restored).map(x => x.a), [0, 0, 4, 2, 3, 1]);
  assert.deepEqual(restored.shown.root, engine.sessionView(hub).root);
});

test('bounded checkpoints retain signatures on resize, reject corrupt reloads and discard closed drafts', () => {
  const rb = new Rollback(engine);
  const m = match(1);
  rb.load(m);
  input(rb, m, 3);
  input(rb, m, 2);
  for (let i = 0; i < 9; i++) rb.advance(m);
  assert.deepEqual([m.rollback.lead, m.rollback.stalls], [8, 3]);
  for (const options of [{ window: 0 }, { window: 9 }, { window: 1.5 }, { delayMs: 5001 }, { tickMs: 0 }, { dropEvery: -1 }]) {
    assert.throws(() => rb.configure(options), refused('OutOfBounds'));
  }
  rb.configure({ window: 1 });
  rb.resize(m);
  assert.deepEqual([m.rollback.lead, m.rollback.inFlight, m.rollback.queued], [1, 1, 1]);
  const damaged = structuredClone(m);
  damaged.prediction[30] ^= 1;
  assert.throws(() => rb.load(damaged), refused('BadLog'));
  assert.throws(() => input(rb, m, 7), refused('BadInput'));
  assert.throws(() => rb.confirm(m), refused('BadTick'));
  rb.close(m);
  assert.equal(input(rb, m, 4), null);
  rb.advance(m);
  assert.deepEqual([m.sent.length, m.rollback.lead, m.rollback.queued], [0, 0, 0]);
  assert.deepEqual(m.shown, engine.sessionView(initial()));
});

const until = async (name, done) => {
  const limit = Date.now() + 5000;
  while (!done()) {
    if (Date.now() > limit) throw Error('timed out waiting for ' + name);
    await pause(5);
  }
};

test('the real client predicts through delayed stream traffic and repairs a missing tail over HTTP', async () => {
  let hub = initial();
  const posted = [], ticks = [], history = [], repairs = [];
  const server = http.createServer(async (req, res) => {
    res.setHeader('Connection', 'close'); // Consecutive tests use separate servers on one loopback port.
    if (req.url === '/act') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const o = JSON.parse(body);
      hub = engine.sessionOffer(hub, o.seat, o.base, o.action, unhex(o.sig));
      posted.push([o.base, o.action]);
      res.end();
    } else {
      const from = Number(new URL(req.url, 'http://localhost').searchParams.get('from'));
      repairs.push(from);
      res.end(frames(ticks.slice(from)));
    }
  }).listen(7510, '127.0.0.1');
  await once(server, 'listening');
  const client = new Client({ engine, seed: keys[0], hub: 'http://127.0.0.1:7510', validators: [],
    rollback: { tickMs: 10, delayMs: 100, dropEvery: 3, window: 6 },
    onChange: c => history.push(c.match.rollback),
  });
  const m = client.match = match(0);
  const emit = () => {
    const out = next(hub, [0, ticks.length ? 0 : 3]);
    hub = out.session;
    ticks.push(out.tick);
    client.heard('tick', { id: m.id, tick: b64(out.tick) });
  };
  try {
    client.look();
    await client.act(4);
    await client.act(2);
    assert.deepEqual(posted, [[0, 4]]);
    emit();
    await until('second signed action', () => posted.length === 2);
    assert.ok(history.some(v => v.confirmed === 0 && v.predicted >= 3));
    assert.deepEqual(posted, [[0, 4], [1, 2]]);
    assert.ok(m.rollback.maxDepth >= 3);
    assert.deepEqual(client.timeline()[0], { tick: 0, a: 4, b: 3, confirmed: true });
    emit();
    emit();
    await until('repaired final packet', () => m.view.tick === 3);
    assert.deepEqual(repairs, [2]);
    assert.equal(m.rollback.networkDropped, 1);
    assert.deepEqual(client.scrub(3), engine.sessionView(hub));
    client.configureRollback({ window: 1, delayMs: 0, dropEvery: 0 });
    assert.ok(m.rollback.lead <= 1);
    client.freeze('closed');
    const state = m.prediction.slice();
    emit();
    client.act(1);
    await pause(35);
    assert.equal(m.view.tick, 3);
    assert.deepEqual(m.prediction, state);
    assert.equal(posted.length, 2);
  } finally {
    client.stop();
    server.close();
    server.closeAllConnections();
  }
});

test('a non-exportable wallet key signs the captured head across ticks, expiry and channel closure', async () => {
  const pair = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
  assert.equal(pair.privateKey.extractable, false);
  const key = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  let hub = ref.freshSession(opening, 5, [key, ...keys.slice(1).map(ref.publicKey)], ref.MAP);
  const signed = [], posted = [], heads = [id];
  let gate = Promise.withResolvers();
  const signer = {
    key,
    async act(session, seat, action) {
      assert.equal(seat, 0);
      const base = engine.sessionView(session).tick;
      signed.push([base, action]);
      await gate.promise;
      assert.equal(engine.sessionView(session).tick, base);
      const d = ref.inputDigest(id, base, heads[base], action);
      return new Uint8Array(await crypto.subtle.sign('Ed25519', pair.privateKey, d));
    },
  };
  const server = http.createServer(async (req, res) => {
    res.setHeader('Connection', 'close'); // Consecutive tests use separate servers on one loopback port.
    let data = '';
    for await (const part of req) data += part;
    const o = JSON.parse(data);
    hub = engine.sessionOffer(hub, o.seat, o.base, o.action, unhex(o.sig));
    posted.push([o.base, o.action]);
    res.end();
  }).listen(7510, '127.0.0.1');
  await once(server, 'listening');
  const client = new Client({ engine, signer, hub: 'http://127.0.0.1:7510', validators: [] });
  const m = client.match = { ...match(0), session: hub, start: hub };
  const advance = () => {
    const { session, tick } = next(hub, [0, 0]);
    hub = session;
    heads.push(ref.tickDigest(id, heads.length - 1, heads.at(-1), tick[4], tick[5], tick.slice(134, 166)));
    client.tick(tick);
    return tick;
  };
  try {
    client.look();
    assert.equal(client.seed, undefined);
    const pending = client.act(4);
    await client.act(2);
    advance();
    assert.deepEqual(signed, [[0, 4]]);
    assert.deepEqual(posted, []);
    gate.resolve();
    await pending;
    await until('ordered wallet responses', () => posted.length === 2);
    assert.deepEqual(posted, [[0, 4], [1, 2]]);
    assert.deepEqual(signed, posted);
    assert.equal(advance()[4], 4 | (1 << 3));
    assert.equal(advance()[4], 2 | (1 << 3));
    assert.equal(m.sent.length, 0);

    gate = Promise.withResolvers();
    const late = client.act(3);
    for (let i = 0; i < 8; i++) advance();
    gate.resolve();
    await late;
    assert.equal(m.rollback.dropped, 1);
    assert.equal(m.sent.length, 0);

    gate = Promise.withResolvers();
    const abandoned = client.act(4);
    client.freeze('closed');
    gate.resolve();
    await abandoned;
    assert.deepEqual(posted, [[0, 4], [1, 2]]);
    assert.equal(m.rollback.queued, 0);
    assert.deepEqual(m.view, m.shown);
  } finally {
    client.stop();
    server.close();
    server.closeAllConnections();
  }
});

test('a signature from the other seat cannot release a draft', () => {
  const rb = new Rollback(engine);
  const m = match(0);
  rb.load(m);
  const { request } = rb.input(m, 4);
  const wrong = engine.sessionAct(keys[1], m.session, 1, 4);
  assert.throws(() => rb.signed(m, request, wrong), refused('BadSignature'));
  assert.deepEqual(m.sent, []);
  assert.deepEqual(m.session, initial());
  rb.cancelDrafts(m);
  assert.equal(m.rollback.queued, 0);
  assert.deepEqual(m.shown.root, engine.sessionView(initial(), [[0, 0]]).root);
});

test('catch-up sends surviving old bases before the draft unlocked by the recovered tick', async () => {
  const posted = [];
  let hub = initial();
  const missed = next(hub, [0, 3]);
  const server = http.createServer(async (req, res) => {
    res.setHeader('Connection', 'close'); // Consecutive tests use separate servers on one loopback port.
    if (req.method === 'GET') {
      hub = missed.session;
      return res.end(frames([missed.tick]));
    }
    if (req.url === '/act') {
      let data = '';
      for await (const part of req) data += part;
      const o = JSON.parse(data);
      posted.push(o.base);
      // The first post never reached the old operator's input queue.
      if (posted.length > 1) hub = engine.sessionOffer(hub, o.seat, o.base, o.action, unhex(o.sig));
    }
    res.end();
  }).listen(7510, '127.0.0.1');
  await once(server, 'listening');
  const client = new Client({ engine, seed: keys[0], hub: 'http://127.0.0.1:7510', validators: [] });
  client.match = match(0);
  try {
    client.look();
    await client.act(4);
    await client.act(2);
    await client.rejoin();
    assert.deepEqual(posted, [0, 0, 1]);
    assert.equal(client.match.rollback.inFlight, 2);
    const a = next(hub, [0, 0]);
    const b = next(a.session, [0, 0]);
    assert.deepEqual([a.tick[4], b.tick[4]], [4 | (1 << 3), 2 | (1 << 3)]);
  } finally {
    client.stop();
    server.close();
    server.closeAllConnections();
  }
});

test('failed storage closes prediction before releasing a signed action', async () => {
  const store = { async put() { throw Error('storage unavailable'); } };
  const client = new Client({ engine, seed: keys[0], hub: 'http://127.0.0.1:7510', validators: [], store });
  const m = client.match = match(0);
  try {
    client.look();
    await client.act(4);
    assert.equal(m.frozen, 'storage unavailable');
    assert.equal(m.rollback.inFlight, 0);
    assert.equal(m.rollback.lead, 0);
    assert.deepEqual(m.sent, []);
  } finally { client.stop(); }
});
