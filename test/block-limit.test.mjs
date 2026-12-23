// The 8 KiB block limit through the WASM boundary: the builder, the optimistic view and replay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Refused, Tx, parseCertified, publishBody, u32 } from '../web/world.mjs';
import { audit } from '../host/node.mjs';
import { engine, solo } from './solo.mjs';

const LIMIT = 8192;
const bytesIn = (block) => block.txs.reduce((n, tx) => n + tx.bytes.length, 0);
const hubOf = (world) => engine.lobby(world).players.find((p) => p.name === 'hub');

test('a burst larger than one block becomes final in order, and the view shows one block of it', () => {
  const c = solo();
  // Every transaction needs the nonce before it, so losing one would strand the rest.
  const sent = Array.from({ length: 70 }, (_, i) => c.tx('hub', Tx.PUBLISH, i + 1, publishBody(engine, 1, u32(i))));
  const size = sent[0].length, fit = Math.floor(LIMIT / size);
  assert.ok(sent.every((tx) => tx.length === size) && fit < 64, 'bytes, not the count, must end the block');
  for (const tx of sent) c.send(tx);
  assert.equal(c.view().pool, 70);
  assert.equal(hubOf(c.view().predicted).nonce, 1 + fit);
  // A nonce read from that view belongs to a waiting transaction. It is refused, not swapped in.
  assert.throws(() => c.send(c.tx('hub', Tx.BOND, 1 + fit, u32(5))), (e) => e instanceof Refused && e.why === 'WrongNonce');

  c.advance(1);
  assert.deepEqual([c.view().height, c.view().pool, hubOf(c.view().final).nonce], [1, 70 - fit, 1 + fit]);
  c.advance(20);
  assert.deepEqual([c.view().height, c.view().pool, hubOf(c.view().final).nonce], [2, 0, 71]);

  const blocks = c.certs.map(parseCertified);
  assert.deepEqual(blocks.map((b) => b.txs.length), [fit, 70 - fit]);
  assert.ok(blocks.every((b) => bytesIn(b) <= LIMIT));
  assert.deepEqual(blocks.flatMap((b) => b.txs.map((tx) => tx.bytes)), sent);
  assert.deepEqual(audit(engine, c.genesis, c.certs).final, c.view().final);
});
