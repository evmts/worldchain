// Games published after genesis, played through real channels and settled by a real chain.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { FAULTED, Reader, Refused, SETTLED, Tx, blob, cat, hex, name16, publishBody, u32 } from '../web/world.mjs';
import { build, describe, templates } from '../web/studio.mjs';
import * as ref from './ref.mjs';
import { engine, solo } from './solo.mjs';
import { model, randomPairs, shapeOf } from './cart.mjs';

const why = (w) => (e) => e instanceof Refused && e.why === w;
const seeds = ['a', 'b', 'hub'].map(ref.seedOf);

/** A solo chain with a bonded hub (1), ann (2) and bob (3), ready to publish. */
function ready() {
  const c = solo();
  let nonce = 1;
  c.send(c.tx('hub', Tx.BOND, nonce++, u32(500)));
  c.send(c.tx('a', Tx.JOIN, 0, name16('ann')));
  c.send(c.tx('b', Tx.JOIN, 0, name16('bob')));
  c.advance(4);
  const lobby = () => engine.lobby(c.view().final);
  const publish = (bytes) => {
    c.send(c.tx('hub', Tx.PUBLISH, nonce++, publishBody(engine, 0, bytes)));
    c.advance(4);
    return lobby().maps.at(-1).entity;
  };
  /** Opens a match on a published map and returns its fresh session. */
  const seat = (map, bytes) => {
    const w = c.view().final, opening = engine.pair(c.chain, w, 1, map, [2, 3]);
    const sigs = seeds.map((s) => engine.openSign(s, c.chain, w, opening, bytes));
    c.send(engine.witnessTx(Tx.OPEN, cat(opening, ...sigs)));
    c.advance(4);
    const lease = lobby().leases.at(-1).entity;
    return { opening, lease, id: engine.openId(opening), session: engine.sessionNew(c.view().final, lease, opening, bytes) };
  };
  return Object.assign(c, { lobby, publish, seat });
}

function playPairs(session, pairs) {
  for (const [i, pair] of pairs.entries()) {
    pair.forEach((a, seat) => { if (a) session = engine.sessionOffer(session, seat, i, a, engine.sessionAct(seeds[seat], session, seat, a)); });
    session = engine.sessionTick(seeds[2], session).session;
  }
  return session;
}

test('WASM reproduces the native golden trace of a cartridge', () => {
  const golden = fs.readFileSync(new URL('../src/game_tests.blood', import.meta.url), 'utf8').match(/GOLDEN: str = "([0-9a-f]{64})"/)[1];
  const bytes = templates(engine)[1], open = ref.opening({ chain: ref.seedOf('chain'), mapBytes: bytes });
  const id = engine.openId(open), pairs = Array.from({ length: 64 }, (_, i) => [i % 5, (i * 3) % 5]);
  let s = ref.freshSession(open, 5, seeds.map(ref.publicKey), bytes), head = id;
  for (const [i, pair] of pairs.entries()) {
    pair.forEach((a, seat) => { if (a) s = engine.sessionOffer(s, seat, i, a, ref.sign(seeds[seat], ref.inputDigest(id, i, head, a))); });
    s = engine.sessionTick(seeds[2], s).session;
    head = ref.tickDigest(id, i, head, ...pair, engine.sessionView(s).root);
  }
  assert.equal(hex(head), golden);
});

test('six games published on one running chain all play, settle and score by their own rules', () => {
  const c = ready(), r = ref.rng(11);
  const before = hex(c.view().chain);
  const total = [0, 0], wins = [0, 0];
  for (const bytes of templates(engine)) {
    const map = c.publish(bytes), { spec } = describe(engine, bytes);
    engine.checkContent(c.lobby().maps.at(-1).row, bytes);
    const m = c.seat(map, bytes), pairs = randomPairs(r);
    const want = [...model(spec, m.id, pairs)];
    let s = playPairs(m.session, pairs.slice(0, 20));
    const mid = engine.sessionView(s);
    assert.deepEqual(shapeOf(mid), want[20], spec.name);
    // Predicting the next tick gives what the hub then signs.
    const guess = engine.sessionView(s, [pairs[20]]);
    assert.deepEqual(shapeOf(guess), want[21], spec.name);
    for (let i = 20; i < 64; i++) {
      pairs[i].forEach((a, seat) => { if (a) s = engine.sessionOffer(s, seat, i, a, engine.sessionAct(seeds[seat], s, seat, a)); });
      s = engine.sessionTick(seeds[2], s).session;
    }
    c.send(engine.sessionSettle(s));
    c.advance(4);
    const got = want[64].pawns.map((p) => p.gems);
    got.forEach((g, i) => { total[i] += g; if (g > got[1 - i]) wins[i]++; });
    const { players, leases } = c.lobby();
    assert.deepEqual(players.slice(1).map((p) => p.points), total, spec.name);
    assert.deepEqual(players.slice(1).map((p) => p.wins), wins, spec.name);
    assert.equal(leases.find((l) => l.entity === m.lease).status, SETTLED);
    c.advance(125); // Past the evidence deadline, so the hub's stake is free again.
  }
  assert.equal(hex(c.view().chain), before);
});

test('a published game cannot change: other bytes neither open nor settle', () => {
  const c = ready();
  const { spec } = describe(engine, templates(engine)[0]);
  const good = build(engine, spec), next = build(engine, { ...spec, version: 2 });
  const map = c.publish(good), row = c.lobby().maps.at(-1).row;
  const w = c.view().final, opening = engine.pair(c.chain, w, 1, map, [2, 3]);
  for (const other of [next, ref.MAP, good.slice(0, -1)]) assert.throws(() => engine.openSign(seeds[0], c.chain, w, opening, other), why('BadContent'));
  const m = c.seat(map, good);
  assert.throws(() => engine.sessionNew(c.view().final, m.lease, m.opening, next), why('BadContent'));
  const s = playPairs(m.session, Array(64).fill([0, 0]));
  const body = new Reader(engine.sessionSettle(s).slice(37)).blob();
  const at = 8; // The game's bytes follow the lease and their own length.
  assert.deepEqual(body.slice(at, at + good.length), good);
  for (const i of [0, 12, 60, good.length - 1]) {
    const bad = body.slice();
    bad[at + i] ^= 1;
    assert.throws(() => c.send(engine.witnessTx(Tx.SETTLE, bad)), why('BadContent'));
  }
  assert.throws(() => c.send(engine.witnessTx(Tx.SETTLE, cat(body.slice(0, 4), blob(next), body.slice(at + good.length)))), why('BadContent'));
  c.send(engine.sessionSettle(s));
  c.advance(4);
  // A new version is a new row beside the old one.
  assert.notEqual(c.publish(next), map);
  assert.deepEqual(c.lobby().maps.find((x) => x.entity === map).row, row);
});

test('content that is not a game can be published but never signed or settled', () => {
  const c = ready();
  const junk = templates(engine)[1].slice();
  junk[junk.length - 3] ^= 1;
  const map = c.publish(junk), w = c.view().final;
  const opening = engine.pair(c.chain, w, 1, map, [2, 3]);
  assert.throws(() => engine.openSign(seeds[0], c.chain, w, opening, junk), why('BadMap'));
  // Even three careless signatures lead nowhere: the seats unlock at the deadline.
  c.send(engine.witnessTx(Tx.OPEN, cat(opening, ...seeds.map((s) => ref.sign(s, engine.openId(opening))))));
  c.advance(4);
  const lease = c.lobby().leases[0].entity;
  assert.throws(() => c.send(engine.witnessTx(Tx.SETTLE, cat(u32(lease), blob(junk), u32(0), u32(0), u32(0), new Uint8Array(64)))), why('BadMap'));
  c.advance(125);
  assert.deepEqual(c.lobby().players.map((p) => p.lease), [null, null, null]);
});

test('the chain accepts exactly the lengths a game can have', () => {
  const c = ready();
  const send = (n) => c.send(c.tx('a', Tx.PUBLISH, 1, publishBody(engine, 0, new Uint8Array(n))));
  for (const n of [1, 67, 69, 79, 513, 2048]) assert.throws(() => send(n), why('BadMap'), String(n));
  for (const [i, n] of [68, 80, 512].entries()) c.send(c.tx('a', Tx.PUBLISH, i + 1, publishBody(engine, 0, new Uint8Array(n))));
});

test('fault evidence carries the game: a wrong root and a fork both cost the hub its stake', () => {
  const bytes = templates(engine)[1];
  const wrong = ready();
  const m = wrong.seat(wrong.publish(bytes), bytes);
  const s = playPairs(m.session, [[4, 3], [2, 1]]);
  const { tick } = engine.sessionTick(seeds[2], s);
  const fake = ref.seedOf('fake');
  // Head after two honest ticks, rebuilt here from the roots of the replayed match.
  let head = m.id;
  for (const [i, pair] of [[4, 3], [2, 1]].entries()) head = ref.tickDigest(m.id, i, head, ...pair, engine.sessionView(playPairs(m.session, [[4, 3], [2, 1]].slice(0, i + 1))).root);
  const lie = cat(tick.slice(0, 134), fake, ref.sign(seeds[2], ref.tickDigest(m.id, 2, head, 0, 0, fake)));
  assert.throws(() => engine.sessionCommit(s, lie), why('Diverged'));
  assert.throws(() => engine.sessionAccuse(s, tick), why('NoFault'));
  wrong.send(engine.sessionAccuse(s, lie));
  wrong.advance(4);
  assert.equal(wrong.lobby().leases[0].status, FAULTED);

  const forked = ready();
  const f = forked.seat(forked.publish(bytes), bytes);
  const seen = playPairs(f.session, Array(64).fill([4, 0])), other = playPairs(f.session, Array(64).fill([0, 0]));
  const settled = engine.sessionSettle(other);
  forked.send(settled);
  forked.advance(4);
  forked.send(engine.sessionCompare(seen, new Reader(settled.slice(37)).blob()));
  forked.advance(4);
  const { players, leases } = forked.lobby();
  assert.deepEqual([leases[0].status, players[0].hub.bond, players[1].wallet, players[2].wallet], [FAULTED, 400, 50, 50]);
});

test('the largest game with the most signatures still fits in one transaction', () => {
  const spec = { ...describe(engine, templates(engine)[0]).spec, name: 'Sixteen letters!', motion: 'slide', meet: 'chase', points: 5, caught: 5, finale: 32, target: 99 };
  const bytes = build(engine, spec);
  assert.equal(bytes.length, 511);
  const c = ready(), m = c.seat(c.publish(bytes), bytes);
  let s = m.session;
  const held = [];
  for (let i = 0; i < 64; i++) {
    held.push([0, 1].map((seat) => engine.sessionAct(seeds[seat], s, seat, 1)));
    // Every action arrives seven ticks late, so none covers the seven before it.
    if (i >= 56) [0, 1].forEach((seat) => { s = engine.sessionOffer(s, seat, i - 7, 1, held[i - 7][seat]); });
    s = engine.sessionTick(seeds[2], s).session;
  }
  const tx = engine.sessionSettle(s);
  const body = new Reader(tx.slice(37)).blob(), r = new Reader(body.slice(8 + bytes.length + 4 + 128));
  assert.equal(r.u32(), 8);
  assert.ok(tx.length <= 2048, String(tx.length));
  c.send(tx);
  c.advance(4);
  assert.equal(c.lobby().leases[0].status, SETTLED);
});
