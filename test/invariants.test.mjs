// Independent WASM verification of credit conservation, fair hub incentives, external blob
// integrity, and Astra-style before/after placement & declared-writer invariants.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import {
  FAULTED, LIVE, Reader, Refused, SETTLED, Tx,
  blob, cat, list, makeGenesis, name16, parseCertified, publishBody, same, txMessage, u8, u32,
} from '../web/world.mjs';
import * as ref from './ref.mjs';
import { artifact, engine, playOut, seated, solo } from './solo.mjs';

const why = (w) => (e) => e instanceof Refused && (!w || e.why === w || assert.fail(`refused with ${e.why}, not ${w}`));
const { u16, EXPECTED_TYPES, EXPECTED_CHAIN_SYSTEMS, EXPECTED_MATCH_SYSTEMS, SYS, TYPE_BY_ID, SYS_BY_ID, HARDCODED_REGISTRY_BYTES, HARDCODED_REGISTRY_HASH, decodeWorldIndependent } = ref;

function encodeWorldIndependent(w, realm = 'chain') {
  const admitted = EXPECTED_TYPES.filter((t) => (realm === 'chain' ? t.placement === 'shared' || t.placement === 'committed' : t.placement === 'channel'));
  return cat(
    u32(w.next),
    list(w.live.map(u32)),
    ...admitted.map((t) => cat(u16(t.id), list([...w.tables.get(t.id)].sort(([a], [b]) => a - b).map(([e, d]) => cat(u32(e), d))))),
  );
}

function rowsMapEq(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (!b.has(k) || !same(v, b.get(k))) return false;
  return true;
}

/** Astra-style independent before/after column-diff + event-replay oracle over raw WASM worlds. */
function assertBeforeAfter(beforeBytes, afterBytes, blockBytes, allowedSysIds) {
  const before = decodeWorldIndependent(beforeBytes, 'chain');
  const after = decodeWorldIndependent(afterBytes, 'chain');
  const allowedSet = new Set(allowedSysIds);
  const allowedTables = new Set();
  let canSpawn = false;
  const touchedKinds = new Set();

  for (const sid of allowedSysIds) {
    const sys = SYS_BY_ID.get(sid);
    assert.ok(sys, `unknown system ${sid}`);
    if (sys.spawns) canSpawn = true;
    for (const tid of sys.writes) {
      const ty = TYPE_BY_ID.get(tid);
      assert.ok(ty && (ty.placement === 'shared' || ty.placement === 'committed'), `misplaced write ${tid}`);
      allowedTables.add(tid);
      touchedKinds.add(ty.kind);
    }
  }

  // Entity set diff.
  if (!canSpawn) {
    assert.equal(after.next, before.next, 'undeclared next entity change');
    assert.deepEqual(after.live, before.live, 'undeclared live entity set change');
    assert.deepEqual(after.roots.entities, before.roots.entities, 'entities root moved without spawn permission');
  } else {
    assert.ok(after.next >= before.next, 'next entity decreased');
    const beforeLive = new Set(before.live);
    for (const e of after.live) {
      assert.ok(e >= before.next || beforeLive.has(e), `entity ${e} resurrected`);
    }
  }

  // Raw table byte diff.
  for (const [tid, afterRows] of after.tables) {
    const beforeRows = before.tables.get(tid);
    const ty = TYPE_BY_ID.get(tid);
    assert.ok(ty.placement === 'shared' || ty.placement === 'committed', `non-chain placement ${ty.placement}`);
    if (!rowsMapEq(beforeRows, afterRows)) {
      assert.ok(allowedTables.has(tid), `undeclared write to table ${ty.name} (${tid})`);
    }
  }

  // Unaffected kind roots must stay identical.
  assert.deepEqual(after.roots.systems, before.roots.systems);
  assert.deepEqual(after.roots.placement, before.roots.placement);
  if (!touchedKinds.has('component')) assert.deepEqual(after.roots.components, before.roots.components);
  if (!touchedKinds.has('resource')) assert.deepEqual(after.roots.resources, before.roots.resources);
  if (!touchedKinds.has('content')) assert.deepEqual(after.roots.content, before.roots.content);
  if (!touchedKinds.has('lease')) assert.deepEqual(after.roots.leases, before.roots.leases);

  // Conservation check directly on decoded tables (using BigInt to detect u32 overflow cleanly).
  const readU32 = (buf) => new Reader(buf).u32();
  const supply = BigInt(readU32(after.tables.get(2).get(0)));
  let total = 0n;
  for (const d of after.tables.get(14).values()) total += BigInt(readU32(d));
  for (const d of after.tables.get(16).values()) total += BigInt(readU32(d));
  assert.equal(total, supply, `credit conservation violated: total=${total}, supply=${supply}`);

  // Independent root check against WASM's own `roots()`.
  const wasmRoots = engine.roots(afterBytes);
  for (const k of Object.keys(after.roots)) assert.deepEqual(wasmRoots[k], after.roots[k], `root ${k}`);

  // Event-level writer check + independent mirror replay back to `afterBytes`.
  if (blockBytes) {
    const events = engine.blockEvents(beforeBytes, blockBytes);
    const mirror = decodeWorldIndependent(beforeBytes, 'chain');
    for (const ev of events) {
      assert.ok(allowedSet.has(ev.system), `event from unexpected system ${ev.system}`);
      const sys = SYS_BY_ID.get(ev.system);
      if (ev.type === 0) {
        assert.ok(sys.spawns, `spawn/despawn event from non-spawning system ${sys.name}`);
        if (ev.data) { mirror.live.push(ev.entity); mirror.next = ev.entity + 1; }
        else mirror.live = mirror.live.filter((x) => x !== ev.entity);
      } else {
        assert.ok(sys.writes.includes(ev.type), `system ${sys.name} emitted undeclared type ${ev.type}`);
        const tbl = mirror.tables.get(ev.type);
        if (ev.data) tbl.set(ev.entity, ev.data); else tbl.delete(ev.entity);
      }
    }
    assert.deepEqual(encodeWorldIndependent(mirror, 'chain'), afterBytes, 'event replay diverged from post-state');
  }
}

function makeChain(grants) {
  const seed = ref.seedOf('v0');
  const genesis = makeGenesis({
    name: 'inv', artifact, registry: HARDCODED_REGISTRY_HASH, epochMs: 500,
    validators: [ref.publicKey(seed)], grants,
  });
  const chain = ref.h('wc/genesis', genesis);
  let node = engine.nodeNew(genesis, 0);
  let epoch = 0;
  const certs = [];
  const step = (msg) => {
    const r = engine.nodeStep(node, epoch, msg, seed);
    node = r.node;
    for (const a of r.actions) if (a.kind === 'final') certs.push(a.cert);
    return r.actions;
  };
  return {
    genesis, chain, certs,
    send: (tx) => step(txMessage(tx)),
    advance: (n) => { while (n--) { epoch++; step(); } },
    view: () => engine.nodeView(node),
    lobby: () => engine.lobby(engine.nodeView(node).final),
    tx: (who, kind, nonce, body) => engine.signTx(ref.seedOf(who), chain, kind, nonce, body),
  };
}

function wrongRootFaultTx(opening, lease, seatNames, hubName, mapBytes = ref.MAP) {
  const id = engine.openId(opening);
  const keys = [...seatNames, hubName].map((n) => ref.publicKey(ref.seedOf(n)));
  const session = ref.freshSession(opening, lease, keys, mapBytes);
  const fakeRoot = ref.seedOf('wrong-root-lie');
  const sig = ref.sign(ref.seedOf(hubName), ref.tickDigest(id, 0, id, 0, 0, fakeRoot));
  const lieTick = cat(u32(0), u8(0), u8(0), new Uint8Array(128), fakeRoot, sig);
  return engine.sessionAccuse(session, lieTick);
}

test('hard-coded independent registry matches world.wasm byte-for-byte and isolates all placements', () => {
  assert.deepEqual(engine.call(1), HARDCODED_REGISTRY_BYTES);
  const written = new Set([...EXPECTED_CHAIN_SYSTEMS, ...EXPECTED_MATCH_SYSTEMS].flatMap((s) => s.writes));
  for (const t of EXPECTED_TYPES) {
    assert.equal(t.placement === 'local', t.size === 0, t.name);
    assert.equal(t.placement === 'committed', t.kind === 'content', t.name);
    assert.equal(written.has(t.id), t.placement !== 'local', t.name);
  }
  const c = solo();
  const genesisWorld = c.view().final;
  const decoded = decodeWorldIndependent(genesisWorld, 'chain');
  assert.deepEqual(engine.roots(genesisWorld).state, decoded.roots.state);
});

test('before/after column-diff oracle verifies every WASM chain transition and catches raw bypasses', () => {
  const c = makeChain([{ key: ref.publicKey(ref.seedOf('hub')), name: 'hub', credits: 1000 }]);
  let prevWorld = c.view().final;
  let seenCerts = 0;

  const verifyNewBlocks = (expectedSysForTxBlock) => {
    while (seenCerts < c.certs.length) {
      const cert = c.certs[seenCerts++];
      const b = parseCertified(cert);
      const events = engine.blockEvents(prevWorld, b.bytes);
      // Mirror to get exact post-state of this single block.
      const m = decodeWorldIndependent(prevWorld, 'chain');
      for (const ev of events) {
        if (ev.type === 0) {
          if (ev.data) { m.live.push(ev.entity); m.next = ev.entity + 1; }
          else m.live = m.live.filter((x) => x !== ev.entity);
        } else {
          const tbl = m.tables.get(ev.type);
          if (ev.data) tbl.set(ev.entity, ev.data); else tbl.delete(ev.entity);
        }
      }
      const nextWorld = encodeWorldIndependent(m, 'chain');
      const systems = b.txs.length > 0 ? expectedSysForTxBlock : [SYS.clock];
      // Check if an expiry occurred in this block.
      const prevDecoded = decodeWorldIndependent(prevWorld, 'chain');
      let expiring = false;
      for (const row of prevDecoded.tables.get(30).values()) {
        if (new Reader(row.subarray(48)).u32() <= b.height) expiring = true;
      }
      const allowed = expiring ? [...new Set([...systems, SYS.expire])] : systems;
      assertBeforeAfter(prevWorld, nextWorld, b.bytes, allowed);
      prevWorld = nextWorld;
    }
    assert.deepEqual(prevWorld, c.view().final);
  };

  // 1. POST_BOND
  c.send(c.tx('hub', Tx.BOND, 1, u32(500)));
  c.advance(4);
  verifyNewBlocks([SYS.clock, SYS.auth, SYS.bond]);

  // 2. JOIN
  c.send(c.tx('a', Tx.JOIN, 0, name16('ann')));
  c.send(c.tx('b', Tx.JOIN, 0, name16('bob')));
  c.advance(4);
  verifyNewBlocks([SYS.clock, SYS.join]);

  // 3. WALK
  const walkBefore = prevWorld;
  c.send(c.tx('a', Tx.WALK, 1, u8(4)));
  c.advance(4);
  verifyNewBlocks([SYS.clock, SYS.auth, SYS.walk]);
  const walkAfter = prevWorld;

  // Self-check control: mutating an undeclared WALLET byte during WALK MUST fail our oracle.
  const tamperedWalk = decodeWorldIndependent(walkAfter, 'chain');
  tamperedWalk.tables.get(14).set(2, u32(999));
  assert.throws(
    () => assertBeforeAfter(walkBefore, encodeWorldIndependent(tamperedWalk, 'chain'), null, [SYS.clock, SYS.auth, SYS.walk]),
    /undeclared write to table wallet/,
  );

  // 4. PUBLISH (map) & PUBLISH (avatar)
  c.send(c.tx('hub', Tx.PUBLISH, 2, publishBody(engine, 0, ref.MAP)));
  c.advance(4);
  verifyNewBlocks([SYS.clock, SYS.auth, SYS.publish]);

  const avBytes = new Uint8Array(crypto.randomBytes(64));
  c.send(c.tx('a', Tx.PUBLISH, 2, publishBody(engine, 1, avBytes)));
  c.advance(4);
  verifyNewBlocks([SYS.clock, SYS.auth, SYS.publish]);

  // 5. OPEN
  const w = c.view().final;
  const o1 = engine.pair(c.chain, w, 1, 4, [2, 3]);
  const sigs1 = ['a', 'b', 'hub'].map((n) => engine.openSign(ref.seedOf(n), c.chain, w, o1, ref.MAP));
  c.send(engine.witnessTx(Tx.OPEN, cat(o1, ...sigs1)));
  c.advance(4);
  verifyNewBlocks([SYS.clock, SYS.open]);

  // 6. SETTLE
  const s1 = playOut(engine.sessionNew(c.view().final, 5, o1, ref.MAP), (i) => [i < 2 ? 4 : 0, 0]);
  c.send(engine.sessionSettle(s1));
  c.advance(4);
  verifyNewBlocks([SYS.clock, SYS.settle]);

  // 7. FAULT (post-settlement Forked)
  const s1Fork = playOut(ref.freshSession(o1, 5, ['a', 'b', 'hub'].map((n) => ref.publicKey(ref.seedOf(n)))), () => [0, 0], 1);
  c.send(engine.sessionCompare(s1Fork, new Reader(engine.sessionSettle(s1).slice(37)).blob()));
  c.advance(4);
  verifyNewBlocks([SYS.clock, SYS.fault]);

  // 8. OPEN second lease and let it EXPIRE (verify BOND untouched by S_EXPIRE!).
  const w2 = c.view().final;
  const o2 = engine.pair(c.chain, w2, 1, 4, [2, 3]);
  const sigs2 = ['a', 'b', 'hub'].map((n) => engine.openSign(ref.seedOf(n), c.chain, w2, o2, ref.MAP));
  c.send(engine.witnessTx(Tx.OPEN, cat(o2, ...sigs2)));
  c.advance(4);
  verifyNewBlocks([SYS.clock, SYS.open]);
  const beforeExpire = prevWorld;
  c.advance(130);
  verifyNewBlocks([SYS.clock, SYS.expire]);
  // Self-check control: mutating BOND during EXPIRE MUST fail our oracle.
  const tamperedExpire = decodeWorldIndependent(prevWorld, 'chain');
  tamperedExpire.tables.get(16).set(1, u32(300));
  assert.throws(
    () => assertBeforeAfter(beforeExpire, encodeWorldIndependent(tamperedExpire, 'chain'), null, [SYS.clock, SYS.expire]),
    /undeclared write to table bond/,
  );
});

test('WASM enforces credit conservation, genesis overflow bounds, bond capacity and fair expiry', () => {
  // Genesis grant sum overflow is refused by WASM.
  const overflowGenesis = makeGenesis({
    name: 'ovf', artifact, registry: HARDCODED_REGISTRY_HASH, epochMs: 500,
    validators: [ref.publicKey(ref.seedOf('v0'))],
    grants: [
      { key: ref.publicKey(ref.seedOf('hub')), name: 'hub', credits: 0xffffffff },
      { key: ref.publicKey(ref.seedOf('a')), name: 'ann', credits: 1 },
    ],
  });
  assert.throws(() => engine.nodeNew(overflowGenesis, 0), why('BadGenesis'));

  // Max-u32 single grant succeeds and conserves exact 0xffffffff through bond + fault.
  const maxChain = makeChain([{ key: ref.publicKey(ref.seedOf('hub')), name: 'hub', credits: 0xffffffff }]);
  maxChain.send(maxChain.tx('hub', Tx.BOND, 1, u32(0xffffffff)));
  maxChain.send(maxChain.tx('a', Tx.JOIN, 0, name16('ann')));
  maxChain.send(maxChain.tx('b', Tx.JOIN, 0, name16('bob')));
  maxChain.send(maxChain.tx('hub', Tx.PUBLISH, 2, publishBody(engine, 0, ref.MAP)));
  maxChain.advance(4);
  const mw = maxChain.view().final;
  const mo = engine.pair(maxChain.chain, mw, 1, 4, [2, 3]);
  const msigs = ['a', 'b', 'hub'].map((n) => engine.openSign(ref.seedOf(n), maxChain.chain, mw, mo, ref.MAP));
  maxChain.send(engine.witnessTx(Tx.OPEN, cat(mo, ...msigs)));
  maxChain.advance(4);
  maxChain.send(wrongRootFaultTx(mo, 5, ['a', 'b'], 'hub'));
  maxChain.advance(4);
  const ml = maxChain.lobby();
  assert.equal(ml.supply, 0xffffffff);
  assert.equal(ml.players[0].hub.bond, 0xffffffff - 100);
  assert.equal(ml.players[1].wallet, 50);
  assert.equal(ml.players[2].wallet, 50);
  assert.equal(ml.players.reduce((s, p) => s + BigInt(p.wallet) + BigInt(p.hub?.bond ?? 0), 0n), BigInt(ml.supply));

  // Bond capacity = 200 (2 STAKE): 2 concurrent leases fit, 3rd fails BondTooSmall;
  // settled lease holds stake until deadline, abandoned lease records expired=1 without slashing bond,
  // and topping up bond preserves hub record.
  const c = makeChain([{ key: ref.publicKey(ref.seedOf('hub')), name: 'hub', credits: 300 }]);
  c.send(c.tx('hub', Tx.BOND, 1, u32(200)));
  for (const [k, name] of [['a', 'ann'], ['b', 'bob'], ['c', 'cat'], ['d', 'dan'], ['e', 'eve'], ['f', 'fay']]) {
    c.send(c.tx(k, Tx.JOIN, 0, name16(name)));
  }
  c.send(c.tx('hub', Tx.PUBLISH, 2, publishBody(engine, 0, ref.MAP)));
  c.advance(4);
  const w0 = c.view().final;
  const openPair = (s0, s1, n0, n1, w = w0) => {
    const o = engine.pair(c.chain, w, 1, 8, [s0, s1]);
    const sigs = [n0, n1, 'hub'].map((n) => engine.openSign(ref.seedOf(n), c.chain, w, o, ref.MAP));
    return { o, tx: engine.witnessTx(Tx.OPEN, cat(o, ...sigs)) };
  };
  const m1 = openPair(2, 3, 'a', 'b');
  const m2 = openPair(4, 5, 'c', 'd');
  const m3 = openPair(6, 7, 'e', 'f');
  c.send(m1.tx);
  c.send(m2.tx);
  assert.throws(() => c.send(m3.tx), why('BondTooSmall'));
  c.advance(4);

  // Settle lease 9 (m1); lease 10 (m2) stays live and is abandoned.
  const s1 = playOut(engine.sessionNew(c.view().final, 9, m1.o, ref.MAP), () => [0, 0]);
  c.send(engine.sessionSettle(s1));
  c.advance(4);
  // Lease 9 is SETTLED (still in challenge window) and lease 10 is LIVE -> 200 bond still full!
  assert.throws(() => engine.pair(c.chain, c.view().final, 1, 8, [6, 7]), why('BondTooSmall'));
  const m3Manual = ref.opening({ chain: c.chain, hub: 1, seats: [6, 7], games: [0, 0], map: 8, validUntil: c.lobby().height + 5 });
  const m3Sigs = ['e', 'f', 'hub'].map((n) => ref.sign(ref.seedOf(n), engine.openId(m3Manual)));
  assert.throws(() => c.send(engine.witnessTx(Tx.OPEN, cat(m3Manual, ...m3Sigs))), why('BondTooSmall'));

  // Advance past deadline: lease 9 (SETTLED) cleans up without incrementing expired;
  // lease 10 (LIVE) unlocks seats and increments expired=1 WITHOUT charging the hub's bond.
  c.advance(130);
  let lob = c.lobby();
  assert.equal(lob.leases.length, 0);
  assert.deepEqual([lob.players[0].hub.bond, lob.players[0].hub.settled, lob.players[0].hub.expired, lob.players[0].hub.faults], [200, 1, 1, 0]);
  assert.equal(lob.players[3].lease, null);
  assert.equal(lob.players[4].lease, null);
  assert.equal(lob.players.reduce((s, p) => s + p.wallet + (p.hub?.bond ?? 0), 0), lob.supply);

  // Posting more bond does NOT erase the hub's settled/expired history.
  c.send(c.tx('hub', Tx.BOND, 3, u32(100)));
  c.advance(4);
  lob = c.lobby();
  assert.deepEqual([lob.players[0].hub.bond, lob.players[0].hub.settled, lob.players[0].hub.expired, lob.players[0].hub.faults], [300, 1, 1, 0]);
  assert.equal(lob.players.reduce((s, p) => s + p.wallet + (p.hub?.bond ?? 0), 0), lob.supply);

  // Self-seated and duplicate-seat openings are rejected by WASM.
  const selfOpen = ref.opening({ chain: c.chain, hub: 1, seats: [1, 2], map: 8, validUntil: lob.height + 5 });
  const selfSigs = ['hub', 'a', 'hub'].map((n) => ref.sign(ref.seedOf(n), engine.openId(selfOpen)));
  assert.throws(() => c.send(engine.witnessTx(Tx.OPEN, cat(selfOpen, ...selfSigs))), why('BadTag'));
});

test('WASM external blob integrity: exhaustive byte-flip and truncation checks on content, settlements and faults', () => {
  // Exhaustive checkContent corruption on a 68-byte map row.
  const row = cat(u32(ref.MAP.length), u32(1), engine.contentDigest(ref.MAP));
  engine.checkContent(row, ref.MAP);
  for (let i = 0; i < ref.MAP.length; i++) {
    const flipped = ref.MAP.slice();
    flipped[i] ^= 1;
    assert.throws(() => engine.checkContent(row, flipped), why('BadContent'));
    assert.throws(() => engine.checkContent(row, ref.MAP.subarray(0, i)), why('BadContent'));
  }
  assert.throws(() => engine.checkContent(row, cat(ref.MAP, u8(0))), why('BadContent'));

  // Zero-length and over-cap content rows are rejected even when digest matches bytes.
  const zeroRow = cat(u32(0), u32(1), engine.contentDigest(new Uint8Array()));
  assert.throws(() => engine.checkContent(zeroRow, new Uint8Array()), why('BadContent'));
  const bigRow = cat(u32(65537), u32(1), engine.contentDigest(new Uint8Array([1])));
  assert.throws(() => engine.checkContent(bigRow, new Uint8Array([1])), why('BadContent'));
  for (let n = 0; n < row.length; n++) assert.throws(() => engine.checkContent(row.subarray(0, n), ref.MAP), why('Truncated'));
  assert.throws(() => engine.checkContent(cat(row, u8(0)), ref.MAP), why('TooLong'));

  // Fault proof with tampered map bytes is rejected with BadContent; settlement with committed invalid GEM1 fails BadMap.
  const c = seated();
  const wrTx = wrongRootFaultTx(c.opening, 5, ['a', 'b'], 'hub');
  const tamperedFault = wrTx.slice();
  // witness_tx header: kind(1) + key(32) + nonce(4) + bodyLen(4) = 41; Fault.WrongRoot: tag(1) + lease(4) + mapLen(4) = 9 -> map starts at 50.
  tamperedFault[50] ^= 1;
  assert.throws(() => c.send(tamperedFault), why('BadContent'));

  // Commit 68 zero bytes (invalid GEM1 map) on chain: consensus finalizes the commitment without fetching external bytes.
  const junkMap = new Uint8Array(68);
  c.send(c.tx('a', Tx.PUBLISH, 1, publishBody(engine, 0, junkMap)));
  c.advance(4);
  const mapEntry = c.lobby().maps.find((m) => m.entity === 6);
  assert.ok(mapEntry);
  engine.checkContent(mapEntry.row, junkMap);
  // Settle lease 5 first so seats are free, then open on junk map 6 and verify settle fails with BadMap.
  c.send(engine.sessionSettle(playOut(c.session(), () => [0, 0])));
  c.advance(4);
  const w = c.view().final;
  const badOpen = ref.opening({ chain: c.chain, hub: 1, seats: [2, 3], games: [1, 1], map: 6, mapBytes: junkMap, validUntil: c.lobby().height + 5 });
  const badSigs = ['a', 'b', 'hub'].map((n) => ref.sign(ref.seedOf(n), engine.openId(badOpen)));
  c.send(engine.witnessTx(Tx.OPEN, cat(badOpen, ...badSigs)));
  c.advance(4);
  const badSettleBody = cat(u32(7), blob(junkMap), blob(new Uint8Array()), u32(0), u32(0), new Uint8Array(64));
  assert.throws(() => c.send(engine.witnessTx(Tx.SETTLE, badSettleBody)), why('BadMap'));
});

test('exhaustive truncation and single-byte flip sweep over signed, settlement and fault transactions', () => {
  const c = seated();
  const walkTx = c.tx('a', Tx.WALK, 1, u8(4));
  const settleTx = engine.sessionSettle(playOut(c.session(), (i) => [i < 2 ? 4 : 0, 0]));
  const faultTx = wrongRootFaultTx(c.opening, 5, ['a', 'b'], 'hub');

  for (const [label, tx] of [['walk', walkTx], ['settle', settleTx], ['fault', faultTx]]) {
    for (let n = 0; n < tx.length; n++) {
      assert.throws(
        () => c.send(tx.subarray(0, n)),
        (e) => e instanceof Refused && e.why !== 'Trap',
        `${label} truncation at ${n} was not cleanly refused`,
      );
    }
    for (let i = 0; i < tx.length; i++) {
      const flipped = tx.slice();
      flipped[i] ^= 1;
      assert.throws(
        () => c.send(flipped),
        (e) => e instanceof Refused && e.why !== 'Trap',
        `${label} bit-flip at byte ${i} was not cleanly refused`,
      );
    }
  }
  // Confirm the original untouched chain is still clean and accepts the real fault tx.
  c.send(faultTx);
  c.advance(4);
  assert.equal(c.lobby().leases[0].status, FAULTED);
  assert.equal(c.lobby().players[0].hub.faults, 1);
});
