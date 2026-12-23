import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import test from 'node:test';
import { serve } from '../host/http.mjs';
import { ChainNode, audit } from '../host/node.mjs';
import { Runtime } from '../web/runtime.mjs';
import { Engine, MAX_CHECKPOINT, Msg, Refused, Tx, Vote, blob, cat, frames, list, name16, parseCertified, txMessage, u8, u32 } from '../web/world.mjs';
import { blockHash, seedOf, sign, voteDigest } from './ref.mjs';
import { engine, seated, solo, wasm } from './solo.mjs';

const why = reason => e => e instanceof Refused && e.why === reason;
const checkpoint = c => frames([c.certs.at(-1), c.view().final]);

test('checkpoint plus fully executed tail agrees with genesis replay through lease expiry', async () => {
  const c = seated();
  const phone = await Engine.load(wasm, c.genesis);
  const head = c.view(), cert = parseCertified(c.certs.at(-1));
  let node = phone.nodeFromCheckpoint(c.genesis, checkpoint(c));
  const start = phone.nodeView(node);
  assert.deepEqual(start.hash, head.hash);
  assert.deepEqual(start.final, head.final);
  assert.equal(start.view, cert.epoch + 1);
  assert.equal(start.tipHeight, head.height);
  assert.equal(start.treeSize + start.pool + start.pendingViews, 0);
  const tail = c.certs.length;
  c.advance(c.lobby().leases[0].deadline - head.height + 2);
  assert.ok(c.certs.length > tail);
  for (const next of c.certs.slice(tail)) node = phone.nodeStep(node, parseCertified(next).epoch, next).node;
  const end = phone.nodeView(node), expected = audit(engine, c.genesis, c.certs);
  assert.deepEqual(end.final, expected.final);
  assert.deepEqual(end.hash, expected.hash);
  assert.equal(phone.lobby(end.final).leases.length, 0);
});

test('checkpoint verifies the pinned chain, certificate, world, boundaries and observer role', () => {
  const c = seated(), cert = c.certs.at(-1), state = c.view().final;
  const b = parseCertified(cert);
  const restore = (msg = cert, world = state) => engine.nodeFromCheckpoint(c.genesis, frames([msg, world]));
  const wrong = c.genesis.slice();
  wrong[4] ^= 1;
  assert.throws(() => engine.nodeFromCheckpoint(wrong, checkpoint(c)), why('WrongChain'));
  assert.throws(() => engine.nodeFromCheckpoint(c.genesis, checkpoint(c), 0), why('Forbidden'));
  assert.throws(() => engine.nodeFromCheckpoint(c.genesis, new Uint8Array(MAX_CHECKPOINT + 1)), why('TooLong'));
  assert.throws(() => engine.call(37, blob(c.genesis), u32(MAX_CHECKPOINT + 1)), why('TooLong'));
  assert.throws(() => engine.nodeFromCheckpoint(c.genesis, cat(checkpoint(c), u8(0))), why('Trailing'));
  assert.throws(() => restore(cat(cert, u8(0))), why('Trailing'));
  assert.throws(() => restore(cert, cat(state, u8(0))), why('Trailing'));
  assert.throws(() => restore(cert, state.slice(0, -1)), why('Truncated'));
  assert.throws(() => restore(c.certs[0]), why('BadBlock'));
  const changed = state.slice();
  changed[0]++; // A different next entity, still a canonical world.
  assert.throws(() => restore(cert, changed), why('BadBlock'));
  const badSignature = cert.slice();
  badSignature[badSignature.length - 1] ^= 1;
  assert.throws(() => restore(badSignature), why('BadSignature'));
  const wrongLeader = cert.slice();
  wrongLeader[1 + 32 + 4 + 4 + 32] = 1;
  assert.throws(() => restore(wrongLeader), why('BadBlock'));
  const signed = (kind, voters) => {
    const digest = voteDigest(c.chain, kind, b.epoch, b.parentView, blockHash(b));
    return cat(u8(Msg.CERTIFIED), b.bytes, u32(b.parentView), u8(kind),
      list(voters.map(i => cat(u8(i), sign(seedOf('v0'), digest)))));
  };
  assert.throws(() => restore(signed(Vote.NOTARIZE, [0])), why('NotFinished'));
  assert.throws(() => restore(signed(Vote.FINALIZE, [])), why('BadSignature'));
  assert.throws(() => restore(signed(Vote.FINALIZE, [0, 0])), why('Unsorted'));
  assert.throws(() => restore(signed(Vote.FINALIZE, [1])), why('BadTag'));
});

test('GET /checkpoint serves the certified head from the journal, excluding pending work', async t => {
  const c = solo(), dir = fs.mkdtempSync('.checkpoint-');
  const node = new ChainNode({ engine, genesis: c.genesis, dir, me: 0, seed: seedOf('v0') });
  const runtime = new Runtime({ node, peers: [], epochMs: 500 });
  const server = await serve({ port: 0, runtime, genesis: c.genesis, wasm });
  t.after(() => {
    server.close();
    node.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // The server's host allowlist uses the configured port, even with an ephemeral listener.
  const get = () => new Promise((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port: server.address().port, path: '/checkpoint', headers: { host: '127.0.0.1:0' } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, data: cat(...chunks) }));
      res.on('error', reject);
    }).on('error', reject);
  });
  assert.equal((await get()).status, 404);
  const join = name => txMessage(c.tx(name, Tx.JOIN, 0, name16(name)));
  node.handle(1, join('ann'));
  node.handle(1, join('bob'));
  assert.equal(node.view().pool, 1);
  const { status, data } = await get();
  assert.equal(status, 200);
  assert.deepEqual(data, frames([node.journal.certs.at(-1), node.view().final]));
  const imported = engine.nodeView(engine.nodeFromCheckpoint(c.genesis, data));
  assert.equal(imported.pool, 0);
  assert.deepEqual(imported.final, node.view().final);
});

test('bootstrap stays at genesis on unavailable routes and never stores invalid peer data', async t => {
  const { initialState } = await import('../web/checkpoint.mjs');
  const { MemoryStore } = await import('../web/client.mjs');
  const c = seated(), store = new MemoryStore();
  let status = 503, body, requests = 0;
  const server = http.createServer((req, res) => {
    requests++;
    res.writeHead(status);
    res.end(body);
  });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const client = { store, engine, genesis: c.genesis, hub: 'http://127.0.0.1:' + server.address().port };
  const fresh = (saved, pending = false) => initialState(client, saved, pending, () => true);
  const initial = engine.nodeNew(c.genesis);
  assert.deepEqual(await fresh(undefined, true), { state: initial, from: 0 });
  assert.deepEqual(await fresh(initial), { state: initial, from: 0 });
  assert.equal(requests, 0);
  for (status of [404, 503]) assert.deepEqual(await fresh(), { state: initial, from: 0 });
  status = 413;
  await assert.rejects(fresh(), why('TooLong'));
  status = 200;
  body = checkpoint(c);
  body[body.length - 1] ^= 1;
  await assert.rejects(fresh(), Refused);
  assert.equal(await store.get('node'), undefined);
  body = checkpoint(c);
  const result = await fresh();
  assert.equal(result.from, c.view().height);
  assert.deepEqual(await store.get('node'), result);
});
