import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Msg, OBSERVER, Tx, Vote, cat, list, makeGenesis, name16, parseCertified, same, txMessage, u8, u32 } from '../web/world.mjs';
import { ChainNode, Journal, audit } from '../host/node.mjs';
import * as ref from './ref.mjs';
import { artifact, engine } from './solo.mjs';

const seed = ref.seedOf('v0');
const keys = [0, 1, 2, 3].map((i) => ref.publicKey(ref.seedOf(`v${i}`)));
const make = (name, validators) => makeGenesis({ name, artifact, registry: ref.h('wc/registry', engine.call(1)), epochMs: 500, validators, grants: [] });
const genesis = make('disk', keys.slice(0, 1)), four = make('disk-4', keys);
const chain = ref.h('wc/genesis', genesis);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-journal-'));
const dir = () => fs.mkdtempSync(path.join(scratch, 'n'));
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
/** The only validator of its chain: whatever it proposes is final in the same step. */
const open = (d, fail) => new ChainNode({ engine, genesis, dir: d, me: 0, seed, fail });
/** Validator 1 of four, the first leader. Alone it can vote but finalize nothing. */
const openOne = (d, fail) => new ChainNode({ engine, genesis: four, dir: d, me: 1, seed: ref.seedOf('v1'), fail });
const follow = (d, fail) => new ChainNode({ engine, genesis, dir: d, fail });

const TXS = [
  txMessage(engine.signTx(ref.seedOf('a'), chain, Tx.JOIN, 0, name16('ann'))),
  ...[4, 4, 4, 2, 2].map((way, i) => txMessage(engine.signTx(ref.seedOf('a'), chain, Tx.WALK, i + 1, u8(way)))),
];
const joinFour = (name) => txMessage(engine.signTx(ref.seedOf(name), ref.h('wc/genesis', four), Tx.JOIN, 0, name16(name)));
// Tick by tick: transactions a follower keeps resending until they are final, then time.
const script = Array.from({ length: 10 }, (_, e) => [...TXS.slice(0, e + 1).map((m) => [e + 1, m]), [e + 1]]).flat();
const feed = (n, [e, m]) => { try { n.handle(e, m); } catch (err) { if (err.name !== 'Refused') throw err; } };
const root = (n) => engine.roots(n.view().final).components;
/** Six blocks, one per tick. */
const grown = (d, fail) => { const n = open(d, fail); TXS.forEach((m, i) => n.handle(i + 1, m)); return n; };
/** The same block with a notarization instead of a finalization. */
const notarized = (cert) => {
  const b = parseCertified(cert), digest = ref.voteDigest(chain, Vote.NOTARIZE, b.epoch, b.parentView, ref.blockHash(b));
  return cat(u8(Msg.CERTIFIED), b.bytes, u32(b.parentView), u8(Vote.NOTARIZE), list([cat(u8(0), ref.sign(seed, digest))]));
};

test('a crash at every write point recovers to the uninterrupted state', () => {
  let points = 0;
  const clean = open(dir(), () => points++);
  for (const s of script) feed(clean, s);
  const want = root(clean);
  assert.equal(engine.lobby(clean.view().final).players[0].nonce, 6);
  assert.ok(points === 18 && clean.journal.certs.length === 6, `${points} write points`);
  for (let kill = 0; kill < points; kill++) {
    const d = dir();
    let left = kill;
    let n = open(d, () => { if (left-- === 0) throw new Error('killed'); });
    for (const s of script) {
      try { feed(n, s); } catch (err) {
        if (err.message !== 'killed') throw err;
        n.journal.close(); // No clean stop: only what was written survives.
        n = open(d);
        feed(n, s);
      }
    }
    assert.ok(left < 0, 'the kill never happened');
    assert.deepEqual(root(n), want, `killed at write ${kill}`);
    assert.deepEqual(engine.roots(audit(engine, genesis, n.journal.certs).final).components, want);
    n.close();
  }
  clean.close();
});

test('a torn tail is dropped; damage anywhere else stops the node', () => {
  const d = dir();
  const n = grown(d);
  n.close();
  const file = path.join(d, 'journal.bin');
  const whole = fs.readFileSync(file);
  const count = n.journal.certs.length;
  fs.writeFileSync(file, whole.subarray(0, whole.length - 5));
  const torn = new Journal(file);
  assert.equal(torn.certs.length, count - 1);
  torn.close();
  const bad = Buffer.from(whole);
  bad[60] ^= 1;
  fs.writeFileSync(file, bad);
  assert.throws(() => new Journal(file), /corrupt at byte 0/);
  fs.writeFileSync(file, whole);
  const again = open(d);
  assert.ok(same(root(again), root(n)));
  again.close();
  fs.rmSync(path.join(d, 'node.bin'));
  assert.throws(() => open(d), /must not guess/);
});

test('a corrupt, missing or older snapshot fails closed even before the first final block', () => {
  const d = dir();
  const node = openOne(d);
  assert.ok(node.handle(1, joinFour('ann')).broadcast.some((b) => b[0] === Msg.PROPOSAL));
  assert.equal(node.view().height, 0);
  node.journal.close();
  const file = path.join(d, 'node.bin');
  const bytes = fs.readFileSync(file);
  for (const at of [0, Math.floor(bytes.length / 2), bytes.length - 1]) {
    const copy = Buffer.from(bytes);
    copy[at] ^= 1;
    fs.writeFileSync(file, copy);
    assert.throws(() => openOne(d), /checksum|snapshot/);
  }
  // Intact, but written by the previous consensus.
  const old = Buffer.from(bytes.subarray(32));
  old.write('WCN1');
  fs.writeFileSync(file, Buffer.concat([createHash('sha256').update(old).digest(), old]));
  assert.throws(() => openOne(d), /version mismatch/);
  fs.rmSync(file);
  assert.throws(() => openOne(d), /must not guess/);
});

test('a snapshot from a different finalized history cannot vote', () => {
  const build = name => {
    const d = dir();
    const node = open(d);
    node.handle(1, txMessage(engine.signTx(ref.seedOf(name), chain, Tx.JOIN, 0, name16(name))));
    assert.equal(node.view().height, 1);
    node.close();
    return d;
  };
  const a = build('ann'), b = build('bob');
  fs.copyFileSync(path.join(a, 'node.bin'), path.join(b, 'node.bin'));
  assert.throws(() => open(b), /diverge|fork/);
});

test('a vote saved before a failed send survives restart, repeats exactly and cannot switch roles', () => {
  const proposals = (out) => out.broadcast.filter((b) => b[0] === Msg.PROPOSAL);
  const reference = openOne(dir());
  const [want] = proposals(reference.handle(1, joinFour('ann')));
  reference.close();

  const d = dir();
  const n = openOne(d, point => { if (point === 'after node') throw new Error('lost power'); });
  assert.throws(() => n.handle(1, joinFour('ann')), /lost power/);
  assert.throws(() => n.handle(1), /restart required/);
  n.close(); // Must not overwrite the new snapshot with old memory.
  assert.throws(() => new ChainNode({ engine, genesis: four, dir: d, me: OBSERVER }), /another validator/);
  const recovered = openOne(d);
  // It has something else to propose now, but it already spoke in this view.
  assert.deepEqual(proposals(recovered.handle(1, joinFour('bob'))), []);
  assert.deepEqual(proposals(recovered.handle(2)), [want]);
  recovered.close();
});

test('restart completes a partly appended batch, then finalizes and serves catch-up', () => {
  const source = grown(dir());
  const certs = source.journal.certs;
  assert.equal(certs.length, 6);
  // Five notarized blocks wait for the finalization of the sixth.
  const d = dir();
  const n = follow(d, point => { if (point === 'after journal') throw new Error('power loss'); });
  for (const c of certs.slice(0, 5)) n.handle(7, notarized(c));
  assert.deepEqual([n.view().height, n.view().tipHeight], [0, 5]);
  assert.throws(() => n.handle(7, certs[5]), /power loss/);
  assert.equal(n.journal.certs.length, 1);
  n.close();

  const recovered = follow(d);
  assert.equal(recovered.view().height, 6);
  assert.deepEqual(recovered.journal.certs.map((c) => parseCertified(c).kind), [...Array(5).fill(Vote.NOTARIZE), Vote.FINALIZE]);
  assert.deepEqual(audit(engine, genesis, recovered.journal.certs).hash, source.view().hash);
  for (const now of [8, 9]) {
    source.handle(now, txMessage(engine.signTx(ref.seedOf('a'), chain, Tx.WALK, now - 2, u8(1))));
    recovered.handle(now, source.journal.certs.at(-1));
  }
  const v = recovered.view();
  assert.deepEqual([v.height, v.hash, recovered.journal.certs.length], [8, source.view().hash, 8]);
  source.close();

  let follower = engine.nodeNew(genesis);
  const status = engine.nodeStep(follower, 9).actions.find(a => a.kind === 'broadcast').bytes;
  const { reply } = recovered.handle(9, status);
  for (const cert of reply) follower = engine.nodeStep(follower, 9, cert).node;
  assert.deepEqual(engine.nodeView(follower).hash, v.hash);
  assert.deepEqual(engine.nodeView(follower).final, v.final);
  recovered.close();

  const file = path.join(d, 'journal.bin');
  const complete = fs.readFileSync(file);
  fs.truncateSync(file, complete.length - 1);
  const repaired = follow(d);
  assert.deepEqual(repaired.view().hash, v.hash);
  assert.deepEqual(fs.readFileSync(file), complete);
  repaired.close();

  // A clean snapshot holds only the most recent certificate. Earlier loss
  // demands another trusted copy of the journal before this node runs.
  fs.truncateSync(file, 0);
  assert.throws(() => follow(d), /heights diverge/);
});

test('an answer from the journal never stops inside a batch', () => {
  const n = grown(dir());
  const last = n.journal.certs[5], inner = notarized(last);
  n.close();
  const slice = (certs, from) => ChainNode.prototype.replay.call({ journal: { certs } }, from, certs.length).length;
  const two = [...Array(199).fill(inner), last, ...Array(199).fill(inner), last];
  assert.deepEqual([slice(two, 0), slice(two, 200), slice(Array(600).fill(last), 0)], [400, 200, 256]);
});

test('every partial length, checksum and payload of the final frame is recoverable', () => {
  const d = dir();
  const node = grown(d);
  node.close();
  const file = path.join(d, 'journal.bin');
  const complete = fs.readFileSync(file);
  const prefix = complete.length - 36 - node.journal.certs.at(-1).length;
  assert.ok(prefix > 0);
  for (let at = prefix; at < complete.length; at++) {
    fs.writeFileSync(file, complete.subarray(0, at));
    const j = new Journal(file);
    try {
      assert.equal(j.certs.length, node.journal.certs.length - 1, 'cut at byte ' + at);
      assert.equal(fs.statSync(file).size, prefix);
    } finally { j.close(); }
  }
  const repaired = open(d);
  assert.deepEqual(fs.readFileSync(file), complete);
  assert.deepEqual(repaired.view().hash, node.view().hash);
  repaired.close();
});

test('large finalized blocks are paged by framed bytes before the count limit', () => {
  const n = open(dir());
  for (let i = 0; i < 12; i++) {
    const name = 'join' + i;
    n.handle(0, txMessage(engine.signTx(ref.seedOf(name), chain, Tx.JOIN, 0, name16(name))));
  }
  n.handle(1);
  const [block] = n.journal.certs;
  n.close();
  assert.ok(block.length > 1024);
  const certs = Array(320).fill(block);
  const page = ChainNode.prototype.replay.call({ journal: { certs } }, 10, certs.length);
  assert.equal(page.length, Math.floor(256 * 1024 / (block.length + 4)));
});
