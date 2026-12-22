// 60 random matches, WASM against the plain-object model in ref.mjs, split across workers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker, isMainThread, workerData } from 'node:worker_threads';
import * as ref from './ref.mjs';
import { engine } from './solo.mjs';

const MATCHES = 60, WORKERS = 4;
const seeds = ['a', 'b', 'hub'].map(ref.seedOf);

function match(k) {
  const r = ref.rng(k + 1);
  const map = ref.MAP.slice();
  for (let i = 0; i < 12; i++) { const c = 4 + r(64); if (map[c] === 0) map[c] = 1; }
  const open = ref.opening({ chain: ref.seedOf(`c${k}`), mapBytes: map });
  let s = ref.freshSession(open, 5, seeds.map(ref.publicKey), map);
  const model = new ref.Game(engine.openId(open), map);
  let head = model.id;
  for (let i = 0; i < 64; i++) {
    const act = [r(5), r(5)];
    act.forEach((a, seat) => { if (a) s = engine.sessionOffer(s, seat, i, a, ref.sign(seeds[seat], ref.inputDigest(model.id, i, head, a))); });
    const predicted = engine.sessionView(s, [act]);
    const { session, tick } = engine.sessionTick(seeds[2], s);
    s = session;
    model.step(...act);
    const v = engine.sessionView(s);
    assert.deepEqual({ tick: v.tick, pawns: v.pawns, gems: v.gems }, model.view(), `match ${k} tick ${i}`);
    if (act.some(Boolean)) assert.deepEqual(predicted.root, v.root);
    const root = tick.slice(134, 166);
    assert.deepEqual(root, v.root);
    head = ref.tickDigest(model.id, i, head, ...act, root);
    assert.ok(ref.verify(ref.publicKey(seeds[2]), head, tick.slice(-64)));
  }
}

if (isMainThread) {
  test(`${MATCHES} random matches agree with an independent model, tick by tick`, async () => {
    await Promise.all(Array.from({ length: WORKERS }, (_, w) => new Promise((ok, no) => {
      new Worker(new URL(import.meta.url), { workerData: w }).on('error', no).on('exit', (c) => (c ? no(new Error(`worker ${w} exited ${c}`)) : ok()));
    })));
  });
} else {
  for (let k = workerData; k < MATCHES; k += WORKERS) match(k);
}
