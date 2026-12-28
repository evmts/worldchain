// What survives a crash or a reload between two steps of a match, and what a client does with
// signed statements that contradict each other. The first test runs real processes. The others
// stop a hub or a client at an exact point, on a chain with one validator.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Tx, FAULTED, LIVE, SETTLED, cat, frames, hex, name16, parseCertified, publishBody, u8, u32 } from '../web/world.mjs';
import { Client } from '../web/client.mjs';
import { serve } from '../host/http.mjs';
import { Hub } from '../host/hub.mjs';
import { boot, play, settledState, until } from './harness.mjs';
import * as ref from './ref.mjs';
import { engine, playOut, seated, solo } from './solo.mjs';

/** Copies on every access, as IndexedDB does, so a test cannot pass by sharing an object. */
class DiskStore {
  constructor(data = {}) { this.data = new Map(Object.entries(data)); }
  async get(k) { return structuredClone(this.data.get(k)); }
  async put(k, v) { this.data.set(k, structuredClone(v)); }
  async drop(k) { this.data.delete(k); }
}

test('a hub, both players and two validators stop while an opening waits for finality', { timeout: 60_000 }, () => boot(7460, async ({ net, up, down, player, view }) => {
  const who = ['ann', 'bob'].map((name) => [name, { store: new DiskStore(), seed: new Uint8Array(randomBytes(32)) }]);
  const before = await Promise.all(who.map(([name, o]) => player(name, o)));
  const face = new Uint8Array(randomBytes(32));
  await before[0].setAvatar(face);
  const row = await until('the avatar and the map', () => before[1].final.maps.length && before[1].final.players.find((p) => p.name === 'ann').avatar);
  // Two of four validators notarize nothing, so the opening reaches a pool and stays there.
  await Promise.all([down('validator-2'), down('validator-3')]);
  await until('an idle pool', async () => (await view(0)).pool === 0);
  await Promise.all(before.map((c) => c.queue()));
  await until('the opening in a pool', async () => (await view(0)).pool > 0);
  await down('hub');
  before.forEach((c) => c.stop());
  assert.ok(before.every((c) => !c.match), 'the match started before finality');

  await Promise.all(['validator-2', 'validator-3', 'hub'].map(up));
  const [a, b] = await Promise.all(who.map(([, o]) => player(null, o)));
  await until('the match both had signed', () => a.match && b.match);
  assert.deepEqual(await b.content(row), face, 'the avatar did not survive the hub');
  const stop = play(a, b);
  await until('settlement', () => a.last && b.last, 25_000);
  stop();
  assert.deepEqual([a.last.outcome, b.last.outcome], ['settled', 'settled']);
  assert.deepEqual(a.last.gems, b.last.gems);
  await settledState(net, view, a);
}));

/** A chain where hub 1 is bonded, ann is 2, bob is 3 and the map is 4. Nobody is seated. */
function lobby() {
  const c = solo();
  c.send(c.tx('hub', Tx.BOND, 1, u32(500)));
  c.send(c.tx('a', Tx.JOIN, 0, name16('ann')));
  c.send(c.tx('b', Tx.JOIN, 0, name16('bob')));
  c.send(c.tx('hub', Tx.PUBLISH, 2, publishBody(engine, 0, ref.MAP)));
  c.advance(2);
  let nonce = 1;
  // A follower finalizes a block when it sees the next one, so a walk keeps them coming.
  c.walk = (n) => { while (n--) { c.send(c.tx('a', Tx.WALK, nonce, u8(nonce % 2 ? 4 : 3))); nonce++; c.advance(1); } c.advance(4); };
  c.walk(1);
  return c;
}

/** A hub on that chain without a network. `posted` holds what it submits. */
function openHub(c, dir) {
  const hub = new Hub({ engine, genesis: c.genesis, seed: c.hub, dir, peers: [], map: ref.MAP, tickMs: 1 });
  hub.posted = [];
  hub.submit = (tx) => { Hub.prototype.submit.call(hub, tx); hub.posted.push(tx); };
  hub.catchUp = () => { c.certs.forEach((cert) => hub.runtime.receive(cert)); hub.setUp(); hub.follow(); };
  hub.catchUp();
  return hub;
}

/** Ends a hub without a clean stop: only what it wrote survives. */
function crash(hub) {
  for (const m of hub.matches.values()) { clearInterval(m.timer); clearTimeout(m.wait); }
  hub.node.journal.close();
}

/** Pairs ann and bob and gives the hub both signatures. */
function agree(c, hub) {
  hub.waiting = [2, 3];
  hub.pairUp();
  const [[id, o]] = hub.offers;
  ['a', 'b'].forEach((n, seat) => hub.sign(id, seat, engine.openSign(ref.seedOf(n), c.chain, c.view().final, o.opening, ref.MAP)));
  return id;
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-recovery-'));
const fresh = () => fs.mkdtempSync(path.join(scratch, 'hub-'));
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

test('a hub that dies after a durable write finishes that step when it returns', async () => {
  const c = lobby(), dir = fresh();
  const opening = (id) => path.join(dir, 'openings', id);

  // Signed and saved, but never submitted.
  let hub = openHub(c, dir);
  hub.submit = () => {};
  const id = agree(c, hub);
  const saved = fs.readFileSync(opening(id));
  crash(hub);
  hub = openHub(c, dir);
  assert.equal(hub.posted.length, 1);
  hub.follow();
  assert.equal(hub.posted.length, 1, 'the pool already holds the opening');

  // The lease becomes final while the hub is down.
  crash(hub);
  c.send(hub.posted[0]);
  c.advance(6);
  hub = openHub(c, dir);
  const m = hub.matches.get(id);
  assert.deepEqual([m.seats, engine.sessionView(m.session).tick, fs.existsSync(opening(id))], [[2, 3], 0, false]);

  // Some ticks later it dies again, and the opening it had finished with is still on disk. To
  // start that match over would sign a second history.
  hub.play(m);
  await until('some ticks', () => m.ticks.length > 9);
  crash(hub);
  const ticks = m.ticks.slice();
  fs.writeFileSync(opening(id), saved);
  hub = openHub(c, dir);
  const again = hub.matches.get(id);
  assert.deepEqual(again.ticks, ticks);
  assert.equal(engine.sessionView(again.session).tick, ticks.length);
  assert.equal(fs.existsSync(opening(id)), false);

  // The last tick is saved, but neither the tick nor the settlement leaves the process.
  Object.assign(hub, { emit() {}, finish: (x) => clearInterval(x.timer) });
  hub.play(again);
  await until('the last tick', () => engine.sessionView(again.session).finished);
  crash(hub);
  assert.deepEqual(hub.posted, []);
  hub = openHub(c, dir);
  assert.deepEqual(hub.posted, [engine.sessionSettle(again.session)]);
  assert.equal(hub.matches.get(id).ticks.length, 64, 'players can still fetch the last tick');
  c.send(hub.posted[0]);
  c.advance(4);
  hub.catchUp();
  const { players, leases } = engine.lobby(c.view().final);
  assert.deepEqual([players[0].hub.settled, players[0].hub.faults, leases[0].status], [1, 0, SETTLED]);
  assert.deepEqual([hub.posted.length, hub.matches.size, fs.readdirSync(path.join(dir, 'matches'))], [1, 0, []]);
  crash(hub);
});

test('an opening the chain can no longer accept is dropped, and both players wait again', () => {
  const c = lobby(), dir = fresh();
  let hub = openHub(c, dir);
  agree(c, hub);
  hub.waiting = [3]; // Bob's stream dropped and he asked again.
  hub.pairUp();
  assert.equal(hub.offers.size, 1);
  crash(hub);
  c.walk(40);
  hub = openHub(c, dir);
  assert.deepEqual([hub.offers.size, hub.posted.length, hub.waiting], [0, 0, [2, 3]]);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'openings')), []);
  crash(hub);
});

/** Ann and bob, connected to a hub in the lobby. It pairs and expires offers only when told to. */
async function connected(t, port) {
  const c = lobby(), hub = openHub(c, fresh());
  const server = await serve({ port, runtime: hub.runtime, genesis: c.genesis, wasm: new Uint8Array(), routes: (...a) => hub.route(...a) });
  let node = engine.nodeNew(c.genesis), clock = 0;
  for (const cert of c.certs) ({ node } = engine.nodeStep(node, parseCertified(cert).epoch, cert));
  hub.now = () => clock;
  hub.expire = () => { clock += 15_000; hub.pairUp(); };
  const players = ['a', 'b'].map((n) => new Client({ engine, genesis: c.genesis, seed: ref.seedOf(n), hub: `http://127.0.0.1:${port}`, validators: [], store: new DiskStore({ node }) }));
  t.after(() => { players.forEach((p) => p.stop()); server.close(); server.closeAllConnections(); crash(hub); });
  await Promise.all(players.map((p) => p.start()));
  await until('both streams', () => hub.streams.size === 2);
  await Promise.all(players.map((p) => p.queue()));
  return { hub, ann: players[0], bob: players[1] };
}

/** Loses a client's signing requests while `lost()` is true. `post` reports a lost request as null. */
function losing(client, lost) {
  const post = client.post;
  client.post = (path, data) => (path === 'sign' && lost() ? Promise.resolve(null) : post.call(client, path, data));
}

test('one lost signing request does not cost two players their match', async (t) => {
  const { hub, bob } = await connected(t, 7491);
  let lost = 0;
  losing(bob, () => !lost++);
  hub.pairUp();
  const [[, offer]] = hub.offers;
  await until('both signatures', () => offer.tx, 5_000);
  assert.deepEqual([lost, bob.refused, hub.posted], [2, null, [offer.tx]]);
});

test('a player whose offer ran out unsigned asks for another, but not without end', async (t) => {
  const { hub, ann, bob } = await connected(t, 7492);
  let down = true;
  losing(bob, () => down);
  const unsigned = async () => {
    hub.pairUp();
    const [[, offer]] = hub.offers;
    await until('one signature and one refusal', () => offer.sigs.some(Boolean) && bob.refused, 5_000);
  };
  await unsigned();
  hub.expire();
  await until('both players to wait again', () => hub.waiting.length === 2, 5_000);
  await until('the refusal to clear', () => !bob.refused, 5_000);
  await unsigned();
  hub.expire();
  await until('both players to wait again', () => hub.waiting.length === 2, 5_000);
  await until('the refusal to clear', () => !bob.refused, 5_000);

  // An offer holds the opponent's seat too, so the third is the last for a client that cannot sign.
  await unsigned();
  hub.expire();
  await new Promise((ok) => setTimeout(ok, 300));
  const stopped = () => assert.deepEqual([hub.waiting, bob.wanted, bob.refused], [[ann.me.entity], true, 'Hub unavailable']);
  stopped();

  // Nor does a new stream start it asking again.
  bob.abort.abort();
  await until('the stream to drop', () => !bob.connected, 5_000);
  await until('the stream to return', () => bob.connected, 5_000);
  await new Promise((ok) => setTimeout(ok, 300));
  stopped();

  // The player can still ask by hand.
  down = false;
  await bob.queue();
  hub.pairUp();
  const [[, offer]] = hub.offers;
  await until('both signatures', () => offer.tx, 5_000);
});

test('a player who signed an offer and left is not queued again', async (t) => {
  const { hub, ann, bob } = await connected(t, 7493);
  losing(bob, () => true);
  hub.pairUp();
  const [[, offer]] = hub.offers;
  await until('the signature from ann', () => offer.sigs.some(Boolean), 5_000);
  await Promise.all([ann.leaveQueue(), bob.leaveQueue()]);
  hub.expire();
  assert.deepEqual([hub.offers.size, hub.waiting], [0, []]);
});

test('a hub whose chain copy is behind keeps what it signed', () => {
  const c = lobby(), dir = fresh();
  const reset = () => { fs.rmSync(path.join(dir, 'chain'), { recursive: true }); return new Hub({ engine, genesis: c.genesis, seed: c.hub, dir, peers: [], map: ref.MAP }); };
  let hub = openHub(c, dir);
  const id = agree(c, hub);
  const [tx] = hub.posted;
  crash(hub);
  hub = reset(); // At genesis this hub knows neither player.
  hub.follow();
  assert.equal(hub.offers.size, 1);
  crash(hub);
  c.send(tx);
  c.advance(6);
  crash(openHub(c, dir));
  hub = reset();
  hub.follow();
  assert.deepEqual([hub.offers.size, hub.matches.has(id)], [0, true]);
  crash(hub);
});

test('a hub refuses to guess what it signed', async () => {
  const c = lobby(), dir = fresh();
  const hub = openHub(c, dir);
  const id = agree(c, hub);
  crash(hub);
  const file = path.join(dir, 'openings', id);
  const bytes = fs.readFileSync(file);
  bytes[bytes.length - 100] ^= 1;
  fs.writeFileSync(file, bytes);
  assert.throws(() => openHub(c, dir), /damaged/);
});

/** Ann's client on the chain from `seated`, restored from what she saved before she lost her tab. */
async function ann(c, { hub = 'http://127.0.0.1:1', store } = {}) {
  let node = engine.nodeNew(c.genesis);
  for (const cert of c.certs) ({ node } = engine.nodeStep(node, parseCertified(cert).epoch, cert));
  store ??= new DiskStore({ node, offers: [{ id: hex(engine.openId(c.opening)), opening: c.opening, map: ref.MAP, seat: 0 }] });
  const client = new Client({ engine, genesis: c.genesis, seed: ref.seedOf('a'), hub, validators: [], store });
  client.posted = [];
  client.submit = (tx) => { client.posted.push(tx); Client.prototype.submit.call(client, tx); };
  await client.start();
  return client;
}

/** Ticks a hub signs for `n` steps, and the session after them. */
function hubPlays(session, n, actions = () => [0, 0]) {
  const ticks = [];
  for (let i = 0; i < n; i++) {
    const at = engine.sessionView(session).tick;
    actions(at).forEach((a, seat) => { if (a) session = engine.sessionOffer(session, seat, at, a, engine.sessionAct(ref.seedOf('ab'[seat]), session, seat, a)); });
    const r = engine.sessionTick(ref.seedOf('hub'), session);
    session = r.session;
    ticks.push(r.tick);
  }
  return { session, ticks };
}

function table() {
  const c = seated();
  c.advance(3); // A follower trails the validator by a block.
  return c;
}

const faulted = (c, tx) => {
  c.send(tx);
  c.advance(4);
  const { players, leases } = c.lobby();
  return [players[0].hub.bond, players[0].hub.faults, players[1].wallet, leases[0].status];
};
const PENALTY = [400, 1, 50, FAULTED];

test('a second signed version of an old tick stops play and proves the fault, across a reload', async () => {
  const c = table();
  const a = await ann(c);
  try {
    assert.equal(a.match?.lease, 5, 'the signed opening did not survive the reload');
    const real = hubPlays(c.session(), 6);
    real.ticks.forEach((t) => a.tick(t));
    real.ticks.forEach((t) => a.tick(t)); // Redelivery is not a conflict.
    assert.deepEqual([a.match.view.tick, a.match.frozen, a.posted], [6, null, []]);
    const past = hubPlays(c.session(), 3).session;
    a.tick(hubPlays(past, 1, () => [0, 3]).ticks[0]); // Tick 3 again, now with a move by bob.
    assert.equal(a.match.frozen, 'Forked');
    assert.equal(a.posted.length, 1);
    a.stop();

    const again = await ann(c, { store: a.store });
    try {
      assert.equal(again.match.frozen, 'Forked');
      assert.equal(again.accused, hex(a.posted[0]));
      assert.deepEqual(again.posted, a.posted, 'the evidence must reach the chain after a reload');
      again.tick(hubPlays(real.session, 1).ticks[0]);
      again.act(4);
      assert.deepEqual([again.match.view.tick, again.match.sent], [6, []]);
      assert.deepEqual(faulted(c, again.posted[0]), PENALTY);
      c.certs.forEach((cert) => again.runtime.receive(cert));
      assert.equal(again.last.outcome, 'faulted');
      assert.deepEqual(again.proofs, []);
    } finally { again.stop(); }
  } finally { a.stop(); }
});

test('evidence outlives the match when a settlement becomes final first', async () => {
  const c = table();
  const a = await ann(c);
  try {
    hubPlays(c.session(), 6, () => [0, 3]).ticks.forEach((t) => a.tick(t));
    // The hub settles another history. Ann reloads before her proof leaves the machine.
    c.send(engine.sessionSettle(playOut(c.session(), (i) => [0, i ? 0 : 1])));
    c.advance(6);
    a.runtime.deliver = async () => {};
    c.certs.forEach((cert) => a.runtime.receive(cert));
    assert.deepEqual([a.last.outcome, a.match, a.posted.length], ['settled', null, 1]);
    a.stop();
    const again = await ann(c, { store: a.store });
    try {
      // The saved node may hold the proof in its pool already. A follower repeats its pool.
      assert.deepEqual([again.proofs.map((p) => p.tx), again.raw.pool], [a.posted, 1]);
      assert.deepEqual(faulted(c, again.proofs[0].tx), PENALTY);
    } finally { again.stop(); }
  } finally { a.stop(); }
});

test('a false root for an old tick is proven from the history before it', async () => {
  const c = table();
  const a = await ann(c);
  try {
    const { ticks } = hubPlays(c.session(), 5, (n) => [n === 1 ? 4 : 0, 0]);
    ticks.forEach((t) => a.tick(t));
    const id = engine.openId(c.opening);
    let head = id;
    for (let i = 0; i < 2; i++) head = ref.tickDigest(id, i, head, ticks[i][4], ticks[i][5], ticks[i].slice(134, 166));
    const root = ref.seedOf('false root');
    a.tick(cat(ticks[2].slice(0, 134), root, ref.sign(c.hub, ref.tickDigest(id, 2, head, 0, 0, root))));
    assert.equal(a.match.frozen, 'Forked');
    assert.deepEqual(faulted(c, a.posted[0]), PENALTY);
  } finally { a.stop(); }
});

test('nothing without the hub\'s signature stops play or accuses anyone', async () => {
  const c = table();
  const a = await ann(c);
  try {
    const real = hubPlays(c.session(), 6, (n) => [0, n === 2 ? 3 : 0]);
    real.ticks.slice(0, 5).forEach((t) => a.tick(t));
    const lie = hubPlays(hubPlays(c.session(), 3).session, 1, () => [0, 4]).ticks[0];
    for (const t of [lie, real.ticks[5]]) {
      for (const at of [4, 140, 200]) { const bad = t.slice(); bad[at] ^= 1; a.tick(bad); }
      a.tick(t.slice(0, 100));
      a.tick(t.slice(0, 2));
    }
    // The hub's signature does not cover bob's, so a damaged copy is not a second statement.
    const copy = real.ticks[2].slice();
    copy[4 + 2 + 64] ^= 1;
    a.tick(copy);
    assert.deepEqual([a.match.view.tick, a.match.frozen, a.accused, a.posted], [5, null, null, []]);
    a.tick(real.ticks[5]);
    assert.equal(a.match.view.tick, 6);
  } finally { a.stop(); }
});

test('a client that reconnects to a rewritten history finds where it forked', async () => {
  const c = table();
  // Ann saw six quiet ticks. The hub now serves a log in which bob moved at tick 2.
  const real = hubPlays(c.session(), 6).ticks;
  const other = hubPlays(c.session(), 12, (n) => [0, n === 2 ? 3 : 0]).ticks;
  let served = real, asked = 0;
  const server = await serve({
    port: 7490, runtime: { receive: () => [] }, genesis: c.genesis, wasm: new Uint8Array(),
    routes: async (req, res, url) => { if (!url.pathname.startsWith('/ticks/')) return null; asked++; return frames(served.slice(Number(url.searchParams.get('from')))); },
  });
  const a = await ann(c, { hub: 'http://127.0.0.1:7490' });
  try {
    await until('the shown history', () => a.match.view.tick === 6);
    served = [...real, ...real.map((t) => { const x = t.slice(); x[0] += 6; return x; })]; // Noise: old signatures on new ticks.
    const before = asked;
    await a.resync();
    await until('one look back', () => asked >= before + 2);
    await new Promise((ok) => setTimeout(ok, 100));
    assert.ok(asked - before < 6, `${asked - before} requests for one bad reply`);
    assert.equal(a.match.frozen, null);
    served = other;
    a.match.audited = undefined;
    await a.resync();
    await until('the fork', () => a.match.frozen);
    assert.equal(a.match.frozen, 'Forked');
    assert.deepEqual(faulted(c, a.posted[0]), PENALTY);
  } finally { a.stop(); server.close(); server.closeAllConnections(); }
});

test('a client that reloads after the last tick settles, and takes its score from the chain', async () => {
  const c = table();
  const a = await ann(c);
  const early = await ann(c); // This copy will miss the end.
  try {
    const { ticks } = hubPlays(c.session(), 64, (i) => [i < 2 ? 4 : 0, 0]);
    ticks.slice(0, 1).forEach((t) => early.tick(t));
    a.runtime.deliver = async () => {}; // The network drops everything ann sends.
    ticks.forEach((t) => a.tick(t));
    assert.equal(a.posted.length, 1);
    a.stop();
    const again = await ann(c, { store: a.store });
    try {
      assert.equal(engine.lobby(again.raw.final).leases[0].status, LIVE);
      assert.deepEqual(again.posted, a.posted, 'the settlement must reach the chain after a reload');
      c.send(again.posted[0]);
      c.advance(6);
      for (const x of [again, early]) {
        c.certs.forEach((cert) => x.runtime.receive(cert));
        assert.deepEqual([x.last.outcome, x.last.gems], ['settled', [1, 0]]);
      }
    } finally { again.stop(); }
  } finally { a.stop(); early.stop(); }
});

test('a client sends its unlanded actions again when the hub comes back', async () => {
  const c = table();
  const got = [];
  const a = await ann(c);
  a.post = async (route, data) => { got.push([route, data.base]); };
  try {
    hubPlays(c.session(), 2).ticks.forEach((t) => a.tick(t));
    a.act(4);
    a.stop();
    const again = await ann(c, { store: a.store });
    try {
      again.post = a.post;
      await again.rejoin();
      assert.deepEqual(got.filter(([r]) => r !== 'queue').slice(-2), [['act', 2], ['ready', undefined]]);
      assert.deepEqual(got.filter(([r]) => r === 'act'), [['act', 2], ['act', 2]]);
      // The hub takes the restored signature as it took the first.
      const [{ base, action, sig }] = again.match.sent;
      assert.equal(engine.sessionView(engine.sessionOffer(hubPlays(c.session(), 2).session, 0, base, action, sig)).tick, 2);
    } finally { again.stop(); }
  } finally { a.stop(); }
});
