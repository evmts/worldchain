import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Tx, makeGenesis, name16, same, txMessage, u8 } from '../web/world.mjs';
import { ChainNode, Journal, audit } from '../host/node.mjs';
import * as ref from './ref.mjs';
import { artifact, engine } from './solo.mjs';

const seed = ref.seedOf('v0');
const genesis = makeGenesis({ name: 'disk', artifact, registry: ref.h('wc/registry', engine.call(1)), epochMs: 500, validators: [ref.publicKey(seed)], grants: [] });
const chain = ref.h('wc/genesis', genesis);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-journal-'));
const dir = () => fs.mkdtempSync(path.join(scratch, 'n'));
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const open = (d, fail) => new ChainNode({ engine, genesis, dir: d, me: 0, seed, fail });
// Epoch by epoch: transactions a follower keeps resending until they are final, then time.
const JOIN = txMessage(engine.signTx(ref.seedOf('a'), chain, Tx.JOIN, 0, name16('ann')));
const WALK = txMessage(engine.signTx(ref.seedOf('a'), chain, Tx.WALK, 1, u8(4)));
const script = Array.from({ length: 14 }, (_, e) => [e >= 4 ? [JOIN, WALK] : [JOIN], e + 1]).flatMap(([txs, e]) => [...txs.map((m) => [e, m]), [e]]);
const feed = (n, [e, m]) => { try { n.handle(e, m); } catch (err) { if (err.name !== 'Refused') throw err; } };
const root = (n) => engine.roots(n.view().final).components;

test('a crash at every write point recovers to the uninterrupted state', () => {
  let points = 0;
  const clean = open(dir(), (p) => { if (p !== 'before journal') points++; });
  for (const s of script) feed(clean, s);
  const want = root(clean);
  assert.equal(engine.lobby(clean.view().final).players[0].nonce, 2);
  assert.ok(points >= 10 && clean.journal.certs.length >= 4, `${points} write points`);
  for (let kill = 0; kill < points; kill++) {
    const d = dir();
    let left = kill;
    let n = open(d, (p) => { if (p !== 'before journal' && left-- === 0) throw new Error('killed'); });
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
    assert.deepEqual(engine.roots(audit(engine, genesis, n.journal.certs).tip).components, want);
    n.close();
  }
  clean.close();
});

test('a torn tail is dropped; damage anywhere else stops the node', () => {
  const d = dir();
  const n = open(d);
  for (const s of script) feed(n, s);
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

test('corrupt or missing snapshot fails closed even before the first final block', () => {
  const d = dir();
  const node = open(d);
  node.handle(1, JOIN);
  node.handle(2);
  assert.equal(node.view().height, 0);
  node.journal.close();
  const file = path.join(d, 'node.bin');
  const bytes = fs.readFileSync(file);
  for (const at of [0, Math.floor(bytes.length / 2), bytes.length - 1]) {
    const copy = Buffer.from(bytes);
    copy[at] ^= 1;
    fs.writeFileSync(file, copy);
    assert.throws(() => open(d), /checksum|snapshot/);
  }
  fs.rmSync(file);
  assert.throws(() => open(d), /must not guess/);
});

test('a snapshot from a different finalized history cannot vote', () => {
  const build = name => {
    const d = dir();
    const node = open(d);
    node.handle(0, txMessage(engine.signTx(ref.seedOf(name), chain, Tx.JOIN, 0, name16(name))));
    for (let i = 1; i <= 4; i++) node.handle(i);
    assert.ok(node.view().height);
    node.close();
    return d;
  };
  const a = build('ann'), b = build('bob');
  fs.copyFileSync(path.join(a, 'node.bin'), path.join(b, 'node.bin'));
  assert.throws(() => open(b), /diverge|fork/);
});

test('a vote saved before a failed send survives restart and cannot switch roles', () => {
  const d = dir();
  const n = open(d, point => { if (point === 'after node') throw new Error('lost power'); });
  n.handle(0, JOIN);
  assert.throws(() => n.handle(2), /lost power/);
  assert.throws(() => n.handle(2), /restart required/);
  n.close(); // Must not overwrite the new snapshot with old memory.
  assert.throws(() => new ChainNode({ engine, genesis, dir: d }), /another validator/);
  const recovered = open(d);
  assert.equal(recovered.view().tipHeight, 1);
  assert.equal(recovered.handle(2).broadcast.length, 0);
  recovered.close();
});

test('restart completes a partly appended batch, then finalizes and serves catch-up', () => {
  const d = dir();
  const n = open(d, point => { if (point === 'after journal') throw new Error('power loss'); });
  n.handle(0, JOIN);
  for (const epoch of [2, 4, 6, 8, 10, 11]) n.handle(epoch);
  assert.equal(n.view().height, 0);
  assert.throws(() => n.handle(12), /power loss/);
  assert.equal(n.journal.certs.length, 1);
  n.close();

  const recovered = open(d);
  assert.equal(recovered.view().height, 6);
  assert.equal(recovered.journal.certs.length, 6);
  assert.deepEqual(audit(engine, genesis, recovered.journal.certs).tipHash, recovered.view().hash);
  recovered.handle(12, WALK);
  for (let epoch = 13; epoch <= 16; epoch++) recovered.handle(epoch);
  const v = recovered.view();
  assert.ok(v.height > 6);
  assert.equal(engine.lobby(v.final).players[0].nonce, 2);
  assert.equal(recovered.journal.certs.length, v.height);

  let follower = engine.nodeNew(genesis);
  const status = engine.nodeStep(follower, 16).actions.find(a => a.kind === 'broadcast').bytes;
  const { reply } = recovered.handle(16, status);
  for (const cert of reply) follower = engine.nodeStep(follower, 16, cert).node;
  assert.deepEqual(engine.nodeView(follower).hash, v.hash);
  assert.deepEqual(engine.nodeView(follower).final, v.final);
  recovered.close();

  const file = path.join(d, 'journal.bin');
  const complete = fs.readFileSync(file);
  fs.truncateSync(file, complete.length - 1);
  const repaired = open(d);
  assert.deepEqual(repaired.view().hash, v.hash);
  assert.deepEqual(fs.readFileSync(file), complete);
  repaired.close();

  // A clean snapshot holds only the most recent certificate. Earlier loss
  // demands another trusted copy of the journal before this validator runs.
  fs.truncateSync(file, 0);
  assert.throws(() => open(d), /heights diverge/);
});

test('every partial length, checksum and payload of the final frame is recoverable', () => {
  const d = dir();
  const node = open(d);
  node.handle(0, JOIN);
  for (let epoch = 2; epoch <= 4; epoch++) node.handle(epoch);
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
