import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Reader, cat, u8, u32, unhex } from '../web/world.mjs';
import { boot, matched, until } from './harness.mjs';
import * as ref from './ref.mjs';

test('a lying hub: a false tick freezes play and costs the hub its stake', { timeout: 45_000 }, () => boot(7230, async ({ net, player }) => {
  const [a, b] = await Promise.all([player('ann'), player('bob')]);
  await matched(a, b);
  const hubSeed = new Uint8Array(fs.readFileSync(path.join(net.dir, 'hub.seed')));
  await until('one tick', () => a.match.view.tick > 0);
  // Sign, with the hub's real key, a tick whose root the rules did not produce.
  const m = a.match, n = m.view.tick, id = unhex(m.id);
  // A session starts with: opening 92, lease 4, three keys 96, map, log.
  const r = new Reader(m.session);
  const open = r.take(92), lease = r.u32(), keys = [r.take(32), r.take(32), r.take(32)], map = r.blob(), log = r.blob();
  // Replay the idle prefix with real hub receipts. A nonempty saved session
  // without its receipts is invalid, even in a test.
  assert.deepEqual(log, new Uint8Array(n * 2));
  let head = id, prefix = ref.freshSession(open, lease, keys, map);
  for (let i = 0; i < n; i++) {
    prefix = net.engine.sessionTick(hubSeed, prefix).session;
    head = ref.tickDigest(id, i, head, 0, 0, net.engine.sessionView(prefix).root);
  }
  const root = ref.seedOf('false root');
  const lie = cat(u32(n), u8(0), u8(0), new Uint8Array(128), root, ref.sign(hubSeed, ref.tickDigest(id, n, head, 0, 0, root)));
  a.tick(lie);
  assert.equal(m.frozen, 'Diverged');
  assert.ok(a.accused);
  await until('the penalty', () => a.last?.outcome === 'faulted' && b.final.players.find((p) => p.hub).hub.faults === 1);
  const hub = b.final.players.find((p) => p.hub);
  assert.equal(hub.hub.bond, 400);
  assert.equal(a.me.wallet, 50);
  assert.equal(a.final.players.reduce((n, p) => n + p.wallet + (p.hub?.bond ?? 0), 0), a.final.supply);
}));
