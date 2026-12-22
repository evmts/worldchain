import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, play, until } from './harness.mjs';
import { hex, SETTLED } from '../web/world.mjs';

test('two simultaneous matches isolate inputs, scores and leases on one hub', { timeout: 60_000 }, () => boot(7320, async ({ net, player, view }) => {
  const players = await Promise.all(['ann', 'bob', 'cam', 'dan'].map(name => player(name)));
  await until('all four seats and map', () => players.every(p => p.final.players.length === 5 && p.final.maps.length));
  await Promise.all(players.map(p => p.queue()));
  await until('two live channels', () => players.every(p => p.match));
  const active = players.filter(p => p.match.id === players[0].match.id);
  const idle = players.filter(p => !active.includes(p));
  assert.equal(active.length, 2);
  assert.equal(idle[0].match.id, idle[1].match.id);
  assert.notEqual(idle[0].match.lease, active[0].match.lease);
  for (const pair of [active, idle]) {
    const ids = new Set(pair.map(p => p.me.entity));
    for (const p of pair) {
      assert.deepEqual(new Set(p.match.seats), ids);
      assert.equal(p.me.lease, p.match.lease);
    }
  }

  // Only the first pair moves. Idle seats must not receive anyone else's gems.
  const stop = play(...active);
  try {
    await until('two settled matches', () => players.every(p => p.last?.outcome === 'settled'), 35_000);
    await until('four validators and four clients with the same finalized state', async () => {
      const nodes = await Promise.all([0,1,2,3].map(view));
      return new Set([...nodes.map(n => n.state), ...players.map(p => hex(net.engine.roots(p.raw.final).state))]).size === 1;
    }, 15_000);
  } finally { stop(); }

  const final = players[0].final;
  assert.equal(final.leases.filter(l => l.status === SETTLED).length, 2);
  assert.equal(final.players.find(p => p.hub).hub.settled, 2);
  assert.equal(final.players.reduce((sum, p) => sum + p.wallet + (p.hub?.bond ?? 0), 0), final.supply);
  assert.ok(active.some(p => p.me.points > 0));
  assert.deepEqual(idle.map(p => p.me.points), [0, 0]);
  for (const p of players) {
    assert.equal(p.me.games, 1);
    assert.equal(p.me.lease, null);
    assert.equal(p.me.points, p.last.gems[p.last.seat]);
    assert.equal(p.me.wins, Number(p.me.points > p.last.gems[1 - p.last.seat]));
  }
}, { epochMs: 200, tickMs: 60 }));
