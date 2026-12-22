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
