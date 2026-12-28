import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseCertified } from '../web/world.mjs';
import { Journal, audit } from '../host/node.mjs';
import { boot, matched, play, settledState, until } from './harness.mjs';
import * as ref from './ref.mjs';

test('lobby, match, settlement, and an audit from genesis', { timeout: 45_000 }, () => boot(7200, async ({ net, player, view }) => {
  const [a, b] = await Promise.all([player('ann'), player('bob')]);
  // Optimistic: the walk shows before any block carries it, then the chain confirms it.
  const x = a.me.x, dir = x + 1 < 32 ? 4 : 3, to = dir === 4 ? x + 1 : x - 1;
  a.walk(dir);
  assert.equal(a.shadow.x, to);
  assert.equal(a.me.x, x);
  await until('both to see the walk', () => a.me.x === to && b.final.players.find((p) => p.name === 'ann').x === to);
  // Committed content: verified bytes, or nothing.
  const face = new Uint8Array(randomBytes(32));
  await a.setAvatar(face);
  const row = await until('the avatar row', () => b.final.players.find((p) => p.name === 'ann').avatar);
  assert.deepEqual(await b.content(row), face);
  const lied = row.slice(); lied[20] ^= 1;
  assert.equal(await b.content(lied), null);

  // Start sampling as soon as either seat sees its match. Waiting for both
  // clients first can cost the opening moves on a busy loopback network.
  const stop = play(a, b);
  try {
    await matched(a, b);
    await until('both seats settled', () => a.last && b.last);
  } finally {
    stop();
  }
  assert.equal(a.last.outcome, 'settled');
  assert.deepEqual(a.last.gems, b.last.gems);
  assert.ok(a.last.gems[0] + a.last.gems[1] > 0, 'nobody collected a gem');
  assert.equal(a.me.points, a.last.gems[a.last.seat]);
  assert.equal(b.me.points, b.last.gems[b.last.seat]);
  assert.equal(a.me.lease, null);
  assert.equal(a.final.players.find((p) => p.hub).hub.settled, 1);
  await settledState(net, view, a);
  // An independent check of the finished chain, from the journal alone.
  const certs = new Journal(path.join(net.dir, 'validator-0', 'journal.bin')).certs;
  const replay = audit(net.engine, net.genesis, certs);
  const last = parseCertified(certs.at(-1));
  assert.equal(replay.height, last.height);
  assert.deepEqual(ref.roots(replay.final).state, last.state);
}, { epochMs: 220, tickMs: 75 }));
