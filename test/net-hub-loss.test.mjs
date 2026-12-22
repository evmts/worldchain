import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, matched, play, settledState, until } from './harness.mjs';

test('the hub dies: a restart resumes the match, and players settle without it', { timeout: 45_000 }, () => boot(7210, async ({ net, up, down, player, view }) => {
  const [a, b] = await Promise.all([player('ann'), player('bob')]);
  await matched(a, b);
  const stop = play(a, b);
  await until('some ticks', () => a.match?.view.tick > 10);
  await down('hub');
  const seen = a.match.view.tick;
  await up('hub');
  await until('play to resume', () => a.match?.view.tick > seen);
  assert.equal(a.match.frozen, null);
  // Stop the hub on the last tick, before its own settlement can matter.
  await until('the final tick', () => (a.match?.view.finished ?? a.last) && (b.match?.view.finished ?? b.last));
  await down('hub');
  stop();
  await until('settlement through the validators', () => a.last?.outcome === 'settled' && b.last?.outcome === 'settled');
  await settledState(net, view, a);
}));
