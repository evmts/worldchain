import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MemoryStore } from '../web/client.mjs';
import { boot, matched, play, settledState, until } from './harness.mjs';

test('a validator crashes and catches up; a reloaded player resumes its match', { timeout: 45_000 }, () => boot(7220, async ({ net, up, down, player, view }) => {
  await down('validator-3');
  const store = new MemoryStore(), seed = new Uint8Array(randomBytes(32));
  const [a, b] = await Promise.all([player('ann', { store, seed }), player('bob')]); // three of four finalize
  await matched(a, b);
  await until('some ticks', () => a.match.view.tick > 5);
  a.stop();
  const again = await player(null, { store, seed });
  assert.ok(again.match, 'the match was not restored');
  const stop = play(again, b);
  await up('validator-3');
  await until('settlement', () => again.last && b.last, 20_000);
  stop();
  assert.equal(again.last.outcome, 'settled');
  await settledState(net, view, again);
  await until('validator 3 to catch up', async () => { const [x, y] = await Promise.all([view(0), view(3)]); return x.height === y.height && x.state === y.state; });
}));
