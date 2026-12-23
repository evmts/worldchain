import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine, Tx, txMessage, name16, u8 } from '../web/world.mjs';
import { Runtime, Follower } from '../web/runtime.mjs';
import { serve } from '../host/http.mjs';
import { ChainNode } from '../host/node.mjs';
import { engine, solo, wasm } from './solo.mjs';
import { seedOf } from './ref.mjs';
import { boot, matched, play, until } from './harness.mjs';

test('a connected follower drains a thousand signed blocks without waiting for each heartbeat', async t => {
  const c = solo();
  const dir = mkdtempSync(join(tmpdir(), 'wc-pages-'));
  const node = new ChainNode({ engine, genesis: c.genesis, me: 0, seed: seedOf('v0'), dir });
  t.after(() => { node.close(); rmSync(dir, { recursive: true }); });
  for (let i = 0; i < 1000; i++) {
    const tx = i === 0 ? c.tx('ann', Tx.JOIN, 0, name16('ann')) : c.tx('ann', Tx.WALK, i, u8(i % 2 ? 4 : 3));
    node.handle(i + 1, txMessage(tx));
  }
  const tip = node.view();
  assert.equal(tip.height, 1000);
  const port = 23840;
  const server = await serve({ port, runtime: new Runtime({ node, epochMs: 2000, peers: [] }), genesis: c.genesis, wasm });
  t.after(() => server.close());
  const fresh = await Engine.load(wasm, c.genesis);
  const follower = new Follower(fresh, fresh.nodeNew(c.genesis));
  const runtime = new Runtime({ node: follower, epochMs: 2000, peers: ['http://127.0.0.1:' + port], follower: true });
  runtime.streaming = true;
  t.after(() => runtime.stop());
  // A single initial probe. No timer can rescue a missed page.
  const start = performance.now();
  runtime.receive(undefined);
  await until('all pages', () => follower.view().height === 1000, 30000);
  assert.deepEqual(follower.view().final, tip.final);
  assert.equal(runtime.turn, 4);
  t.diagnostic('Desktop journal replay in ' + Math.round(performance.now() - start) + ' ms, excluding fixture creation');
});

test('an idle follower sleeps without polling and wakes to the same signed state', () =>
  boot(23850, async ({ player }) => {
    const [a, b] = await Promise.all([player('alice'), player('bob')]);
    await until('quiet lobby', () => a.connected && a.height === b.height && !a.raw.pool && a.final.maps.length);
    const height = a.height, probes = a.runtime.turn;
    a.setHidden(true);
    assert.equal(a.runtime.paused, true);
    await until('closed stream', () => !a.connected);
    b.walk(b.me.x === 31 ? 3 : 4);
    await until('new block while asleep', () => b.height > height && !b.raw.pool);
    assert.equal(a.height, height);
    assert.equal(a.runtime.turn, probes);
    a.setHidden(false);
    await until('resumed and current', () => a.connected && a.height === b.height);
    assert.deepEqual(a.raw.final, b.raw.final);
  }));

test('hiding during a game defers sleep through settlement', () =>
  boot(23860, async ({ player }) => {
    const [a, b] = await Promise.all([player('ann'), player('bob')]);
    await matched(a, b);
    a.setHidden(true);
    assert.ok(!a.runtime.paused);
    const stop = play(a, b);
    try { await until('both settled', () => a.last && b.last); } finally { stop(); }
    assert.equal(a.last.outcome, 'settled');
    await until('idle sleep', () => a.runtime.paused && !a.connected);
    a.setHidden(false);
    await until('resumed', () => a.connected && a.height === b.height);
    assert.deepEqual(a.raw.final, b.raw.final);
  }));
