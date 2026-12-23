import test from 'node:test';
import assert from 'node:assert/strict';
import { Client, MemoryStore } from '../web/client.mjs';
import { FAULTED, hex, parseCertified } from '../web/world.mjs';
import { MAP, seedOf } from './ref.mjs';
import { engine, playOut, seated } from './solo.mjs';

for (const restart of [true, false]) test(
  'a refused proof write keeps the match and head until ' + (restart ? 'restart and replay' : 'the next final block'), async t => {
  const c = seated(), store = new MemoryStore();
  let node = engine.nodeNew(c.genesis);
  for (const cert of c.certs) node = engine.nodeStep(node, parseCertified(cert).epoch, cert).node;
  await store.put('node', node);
  await store.put('offers', [{ id: hex(engine.openId(c.opening)), opening: c.opening, map: MAP, seat: 0 }]);
  const start = async () => {
    const a = new Client({ engine, genesis: c.genesis, seed: seedOf('a'), store, hub: 'http://127.0.0.1:1', validators: [] });
    t.after(() => a.stop());
    await a.start();
    return a;
  };
  const a = await start();
  const { tick } = engine.sessionTick(c.hub, c.session());
  a.tick(tick);
  const tail = c.certs.length;
  c.send(engine.sessionSettle(playOut(c.session(), i => [i ? 0 : 4, 0])));
  c.advance(3);
  const put = store.put.bind(store);
  const blocked = Promise.withResolvers();
  store.put = (k, v) => k === 'proofs' ? blocked.promise : put(k, v);
  for (const cert of c.certs.slice(tail)) a.runtime.receive(cert);
  assert.equal(a.last.outcome, 'settled');
  assert.equal(a.proofs.length, 1);
  assert.deepEqual(await store.get('node'), node);
  blocked.reject(Error('disk full'));
  await Promise.resolve();
  assert.equal(a.refused, 'disk full');
  assert.equal(await store.get('proofs'), undefined);
  assert.equal((await store.get('match')).ticks.length, 1);
  assert.deepEqual(await store.get('node'), node);
  store.put = put;
  if (restart) {
    a.stop();
    const again = await start();
    assert.equal(again.match.view.tick, 1);
    for (const cert of c.certs.slice(tail)) again.runtime.receive(cert);
  } else {
    c.advance(1);
    a.runtime.receive(c.certs.at(-1));
  }
  await Promise.resolve();
  const saved = await store.get('proofs');
  assert.deepEqual(saved, a.proofs);
  assert.equal(await store.get('match'), undefined);
  assert.deepEqual(engine.nodeView(await store.get('node')).hash, c.view().hash);
  c.send(saved[0].tx);
  c.advance(1);
  assert.equal(c.lobby().leases[0].status, FAULTED);
});
