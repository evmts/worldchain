// Settlement and fault proofs through the WASM door, on a chain with one validator.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Reader, Refused, Tx, cat, u8, u32, SETTLED, FAULTED } from '../web/world.mjs';
import { Client } from '../web/client.mjs';
import * as ref from './ref.mjs';
import { engine, playOut, seated } from './solo.mjs';

const why = (w) => (e) => e instanceof Refused && e.why === w;
const settleBody = (tx) => new Reader(tx.slice(37)).blob();

test('a seat settles alone; the score is the replayed one', () => {
  const c = seated();
  assert.equal(c.lobby().players[1].lease, 5);
  const s = playOut(c.session(), (i) => [i < 2 ? 4 : 0, 0]);
  const tx = engine.sessionSettle(s);
  const tampered = tx.slice();
  tampered[37 + 4 + 4 + 4 + 68 + 4 + 5] ^= 1; // one action code in the log
  assert.throws(() => c.send(tampered), Refused);
  c.send(tx);
  c.advance(4);
  const { players, leases } = c.lobby();
  assert.deepEqual([players[1].points, players[1].wins, players[2].points], [1, 1, 0]);
  assert.deepEqual([players[1].lease, players[2].lease, leases[0].status], [null, null, SETTLED]);
  assert.throws(() => c.send(engine.witnessTx(Tx.SETTLE, cat(settleBody(tx)))), why('NoChannel'));
});

test('an unfinished match does not settle, and the deadline frees both seats', () => {
  const c = seated();
  assert.throws(() => engine.sessionSettle(playOut(c.session(), () => [0, 0], 10)), why('NotFinished'));
  c.advance(130);
  const { players, leases } = c.lobby();
  assert.deepEqual([players[1].lease, players[1].points, players[0].hub.expired, leases.length], [null, 0, 1, 0]);
});

test('a hub that settles a second history is caught by the player who saw the first', () => {
  const c = seated();
  const seen = playOut(c.session(), (i) => [i < 9 ? 4 : 0, 0]);
  const other = playOut(c.session(), () => [0, 0]);
  c.send(engine.sessionSettle(other));
  c.advance(4);
  // The client's own watcher finds it in the finalized block.
  const posted = [];
  const watcher = Object.assign(Object.create(Client.prototype), { engine, match: { lease: 5, session: seen }, submit: (tx) => posted.push(tx) });
  c.certs.forEach((cert) => watcher.inspect(cert));
  assert.equal(posted.length, 1);
  c.send(posted[0]);
  c.advance(4);
  const { players, leases, supply } = c.lobby();
  assert.deepEqual([players[0].hub.bond, players[0].hub.faults, players[1].wallet, players[2].wallet], [400, 1, 50, 50]);
  assert.equal(leases[0].status, FAULTED);
  assert.equal(players.reduce((n, p) => n + p.wallet + (p.hub?.bond ?? 0), 0), supply);
});

test('nobody can frame an honest hub', () => {
  const c = seated();
  const s = playOut(c.session(), (i) => [i % 5, (i + 2) % 5]);
  assert.throws(() => engine.sessionCompare(playOut(c.session(), (i) => [i % 5, (i + 2) % 5], 20), settleBody(engine.sessionSettle(s))), why('NoFault'));
  const { session, tick } = engine.sessionTick(ref.seedOf('hub'), c.session());
  assert.throws(() => engine.sessionAccuse(c.session(), tick), why('NoFault'));
  const forged = tick.slice();
  forged[134] ^= 1; // a false root under the honest signature
  assert.throws(() => engine.sessionAccuse(c.session(), forged), why('BadSignature'));
  assert.equal(engine.sessionView(session).tick, 1);
});

test('a hub cannot stretch, repeat or invent an action', () => {
  const c = seated(), hub = ref.seedOf('hub');
  const s = c.session(), id = engine.openId(c.opening);
  const sig = engine.sessionAct(ref.seedOf('a'), s, 0, 4);
  let head = id, run = s;
  const forge = (n, code, sigA) => {
    // The hub signs whatever it likes; the root is honest so only the action is in question.
    const probe = engine.sessionView(run, [[code & 7, 0]]).root;
    return cat(u32(n), u8(code), u8(0), sigA, new Uint8Array(64), probe, ref.sign(hub, ref.tickDigest(id, n, head, code, 0, probe)));
  };
  assert.throws(() => engine.sessionCommit(run, forge(0, 3, sig)), why('BadInput')); // another action
  const first = forge(0, 4, sig);
  const after = engine.sessionCommit(run, first);
  head = ref.tickDigest(id, 0, head, 4, 0, first.slice(134, 166));
  run = after;
  assert.throws(() => engine.sessionCommit(run, forge(1, 4 | 1 << 3, sig)), why('BadInput')); // the same one again
});

test('only the hub signature can establish fault for an impossible action code', () => {
  const c = seated(), s = c.session(), id = engine.openId(c.opening);
  const root = engine.sessionView(s).root;
  const sig = ref.sign(ref.seedOf('hub'), ref.tickDigest(id, 0, id, 255, 0, root));
  const bad = cat(u32(0), u8(255), u8(0), new Uint8Array(128), root, sig);
  const forged = bad.slice();
  forged[forged.length - 1] ^= 1;
  assert.throws(() => engine.sessionAccuse(s, forged), why('BadSignature'));
  c.send(engine.sessionAccuse(s, bad));
  c.advance(4);
  assert.equal(c.lobby().leases[0].status, FAULTED);
  assert.equal(c.lobby().players[0].hub.bond, 400);
});
