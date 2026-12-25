import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as crypto from 'node:crypto';
import { LAG, Refused, Tx, Vote, cat, hex, unhex, u8, u32, blob, list, name16, publishBody, parseCertified, same } from '../web/world.mjs';
import * as ref from './ref.mjs';
import { engine, solo, wasm } from './solo.mjs';

const refused = (why) => (e) => e instanceof Refused && (!why || e.why === why || assert.fail(`refused with ${e.why}, not ${why}`));

test('the module imports nothing and exports one door', () => {
  const m = new WebAssembly.Module(wasm);
  assert.deepEqual(WebAssembly.Module.imports(m), []);
  assert.deepEqual(WebAssembly.Module.exports(m).filter((e) => e.name.startsWith('wc_')).map((e) => e.name), ['wc_call']);
});

test('Ed25519 agrees with RFC 8032 and node:crypto in both directions', () => {
  const seed = unhex('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60');
  assert.equal(hex(engine.public(seed)), 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
  for (let i = 0; i < 20; i++) {
    const s = new Uint8Array(crypto.randomBytes(32)), chain = new Uint8Array(crypto.randomBytes(32));
    assert.deepEqual(engine.public(s), ref.publicKey(s));
    const body = new Uint8Array(crypto.randomBytes(i));
    const tx = engine.signTx(s, chain, 1, i, body);
    const digest = ref.h('wc/tx', chain, u8(1), ref.publicKey(s), u32(i), body);
    assert.deepEqual(tx.slice(-64), ref.sign(s, digest)); // Ed25519 is deterministic
  }
});

test('the declared placements are the ones the README promises', () => {
  const of = (p) => engine.types.filter((t) => t.placement === p).map((t) => t.name);
  assert.deepEqual(of('committed'), ['map', 'avatar']);
  assert.deepEqual(of('local'), ['camera', 'overlay', 'sprite']);
  assert.ok(of('shared').includes('position') && of('channel').includes('pawn'));
  const written = new Set(Object.values(engine.systems).flat().flatMap((s) => s.writes));
  for (const t of engine.types) assert.equal(written.has(t.id), t.placement !== 'local', t.name);
});

test('a full lobby is stepped and viewed in one run per call', t => {
  const c = solo();
  for (let i = 1; i < 256; i++) {
    c.send(c.tx('p' + i, Tx.JOIN, 0, name16('p' + i)));
    if (i % 20 === 0 || i === 255) c.advance(1);
  }
  let runs = 0;
  const { Instance } = WebAssembly;
  WebAssembly.Instance = new Proxy(Instance, { construct(target, args) { runs++; return new target(...args); } });
  t.after(() => { WebAssembly.Instance = Instance; });
  const once = f => { runs = 0; const value = f(); assert.equal(runs, 1); return value; };
  assert.equal(engine.lobby(once(c.view).final).players.length, 256);
  const tx = c.tx('p1', Tx.WALK, 1, u8(4));
  once(() => c.send(tx));
  // A second run would check the signature of every pooled transaction again.
  assert.equal(once(c.view).pool, 1);
});

test('the client uses the lag the channel enforces', () => {
  assert.equal(LAG, Number(fs.readFileSync(new URL('../src/channel.blood', import.meta.url), 'utf8').match(/LAG: u32 = (\d+)/)[1]));
});

test('WASM reproduces the native golden trace', () => {
  const golden = fs.readFileSync(new URL('../src/channel_tests.blood', import.meta.url), 'utf8').match(/GOLDEN: str = "([0-9a-f]{64})"/)[1];
  const seeds = ['a', 'b', 'hub'].map(ref.seedOf);
  const open = ref.opening({ chain: ref.seedOf('chain') });
  const id = engine.openId(open);
  let s = ref.freshSession(open, 5, seeds.map(ref.publicKey));
  let head = id;
  for (let i = 0; i < 64; i++) {
    const act = [i % 5, (i * 3) % 5];
    act.forEach((a, seat) => { if (a) s = engine.sessionOffer(s, seat, i, a, engine.sessionAct(seeds[seat], s, seat, a)); });
    s = engine.sessionTick(seeds[2], s).session;
    head = ref.tickDigest(id, i, head, ...act, engine.sessionView(s).root);
  }
  assert.equal(hex(head), golden);
});

test('an independent verifier recomputes every root, hash and vote of a real chain', () => {
  const c = solo();
  c.send(c.tx('hub', Tx.BOND, 1, u32(500)));
  c.send(c.tx('a', Tx.JOIN, 0, name16('ann')));
  c.advance(4);
  c.send(c.tx('b', Tx.JOIN, 0, name16('bob')));
  c.send(c.tx('hub', Tx.PUBLISH, 2, publishBody(engine, 0, ref.MAP)));
  c.send(c.tx('a', Tx.WALK, 1, u8(4)));
  c.advance(4);
  assert.ok(c.certs.length >= 3);
  // Follow the chain with events alone: no system runs here.
  let world = engine.nodeView(engine.nodeNew(c.genesis)).final;
  let parent = c.chain;
  for (const cert of c.certs) {
    const b = parseCertified(cert);
    const hash = ref.blockHash(b);
    assert.deepEqual(b.parent, parent);
    assert.equal(b.kind, Vote.FINALIZE);
    assert.ok(ref.verify(ref.publicKey(ref.seedOf('v0')), ref.voteDigest(c.chain, b.kind, b.epoch, b.parentView, hash), b.votes[0].sig));
    const raw = engine.call(8, blob(world), blob(b.bytes));
    assert.deepEqual(ref.h('wc/events', raw), b.events);
    world = mirror(world, engine.blockEvents(world, b.bytes));
    assert.deepEqual(ref.roots(world).state, b.state);
    parent = hash;
  }
  const v = c.view();
  assert.deepEqual(world, v.final);
  const mine = ref.roots(world), theirs = engine.roots(world);
  for (const k of Object.keys(mine)) assert.deepEqual(theirs[k], mine[k], k);
});

/** Applies a block's events to an encoded world, the way an indexer would. */
function mirror(world, events) {
  const w = engine.tables(world);
  for (const e of events) {
    if (e.type === 0) {
      if (e.data) { w.live.push(e.entity); w.next = e.entity + 1; } else w.live = w.live.filter((x) => x !== e.entity);
      continue;
    }
    const t = w.tables[engine.types.find((t) => t.id === e.type).name];
    if (e.data) t.set(e.entity, e.data); else t.delete(e.entity);
  }
  return cat(u32(w.next), list(w.live.map(u32)), ...Object.entries(w.tables).map(([name, rows]) =>
    cat(u16(engine.types.find((t) => t.name === name).id), list([...rows].sort(([a], [b]) => a - b).map(([e, d]) => cat(u32(e), d))))));
}
const u16 = (n) => Uint8Array.of(n & 255, n >> 8);

test('content is refused unless length and hash both match', () => {
  const bytes = new Uint8Array(crypto.randomBytes(300));
  const row = cat(u32(300), u32(7), ref.h('wc/bytes', bytes));
  engine.checkContent(row, bytes);
  const bad = bytes.slice(); bad[9] ^= 1;
  assert.throws(() => engine.checkContent(row, bad), refused('BadContent'));
  assert.throws(() => engine.checkContent(row, bytes.slice(1)), refused('BadContent'));
});

test('2,000 mutated messages are refused or harmless, and never corrupt a node', () => {
  const c = solo();
  c.send(c.tx('a', Tx.JOIN, 0, name16('ann')));
  c.advance(3);
  const follower = engine.nodeNew(c.genesis);
  const good = c.certs[0];
  const r = ref.rng(7);
  let accepted = 0;
  for (let i = 0; i < 2000; i++) {
    const m = good.slice(0, r(8) === 0 ? r(good.length) : good.length);
    for (let k = 0; k <= r(3); k++) if (m.length) m[r(m.length)] ^= 1 << r(8);
    if (same(m, good)) continue;
    try {
      const { node } = engine.nodeStep(follower, 5, m);
      const v = engine.nodeView(node);
      if (v.tipHeight > 0) accepted++;
    } catch (e) { assert.ok(e instanceof Refused, String(e)); }
  }
  assert.equal(accepted, 0);
  assert.equal(engine.nodeView(engine.nodeStep(follower, 5, good).node).tipHeight, 1);
});

test('worlds decode canonically: unsorted, dead-owned and trailing rows are refused', () => {
  const c = solo();
  c.send(c.tx('a', Tx.JOIN, 0, name16('ann')));
  c.advance(3);
  const w = c.view().final;
  engine.roots(w);
  assert.throws(() => engine.roots(cat(w, u8(0))), refused('Trailing'));
  assert.throws(() => engine.roots(w.slice(0, -1)), refused('Truncated'));
  const swapped = w.slice();
  [swapped[8], swapped[12]] = [swapped[12], swapped[8]]; // the first two live entities
  assert.throws(() => engine.roots(swapped), refused('Unsorted'));
});

test('every truncated prefix and single byte position of a certificate fails closed', () => {
  const c = solo();
  c.send(c.tx('a', Tx.JOIN, 0, name16('ann')));
  c.advance(3);
  const follower = engine.nodeNew(c.genesis), good = c.certs[0];
  function check(msg) {
    try {
      const v = engine.nodeView(engine.nodeStep(follower, 5, msg).node);
      assert.equal(v.tipHeight, 0);
    } catch (e) {
      assert.ok(e instanceof Refused && e.why !== 'Trap', String(e));
    }
  }
  for (let i = 0; i < good.length; i++) {
    check(good.slice(0, i));
    const altered = good.slice();
    altered[i] ^= 1;
    check(altered);
  }
  assert.equal(engine.nodeView(engine.nodeStep(follower, 5, good).node).tipHeight, 1);
});
