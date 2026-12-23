// A running network gets a new game: the hub restarts with another map file and nothing else.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hex, same } from '../web/world.mjs';
import { describe, templates } from '../web/studio.mjs';
import { boot, matched, play, settledState, until } from './harness.mjs';

test('a hub switches a live chain to a published game by its map argument alone', async () => {
  await boot(7480, async ({ net, up, down, player, view }) => {
    const ann = await player('ann'), bob = await player('bob');
    const chain = hex(ann.raw.chain);
    await until('the first map', () => ann.final.maps.length === 1);
    const game = templates(net.engine)[4], { spec } = describe(net.engine, game);
    await down('hub');
    fs.writeFileSync(path.join(net.dir, 'map.bin'), game);
    await up('hub');
    await until('the game', () => [ann, bob].every((c) => c.final.maps.length === 2));
    assert.ok(same(ann.final.maps[1].row.slice(8), net.engine.contentDigest(game)));
    const stop = play(ann, bob);
    try {
      await matched(ann, bob);
      assert.deepEqual([...ann.match.view.tiles], spec.tiles);
      await until('both to settle', () => ann.last && bob.last, 30_000);
    } finally { stop(); }
    assert.deepEqual([ann.last.outcome, bob.last.outcome], ['settled', 'settled']);
    assert.deepEqual(ann.last.gems, bob.last.gems);
    assert.ok(Math.max(...ann.last.gems) > 0 && Math.max(...ann.last.gems) <= spec.target + 1, String(ann.last.gems));
    await settledState(net, view, ann);
    assert.equal(hex(ann.raw.chain), chain);
  });
});
