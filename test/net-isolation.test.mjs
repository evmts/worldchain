import test from 'node:test';
import assert from 'node:assert/strict';
import { boot } from './harness.mjs';

test('two networks sharing a preferred slot stay isolated across a validator restart', { timeout: 30_000 }, () =>
  boot(7200, async (first) => {
    await first.down('validator-3');
    await boot(7200, async (second) => {
      const endpoints = ({ net }) => [net.hub, ...net.validators];
      assert.equal(new Set([...endpoints(first), ...endpoints(second)]).size, 10);
      assert.notDeepEqual(first.net.genesis, second.net.genesis);
      await first.up('validator-3');
      for (const instance of [first, second]) {
        const response = await fetch(instance.net.validators[3] + '/genesis');
        assert.deepEqual(new Uint8Array(await response.arrayBuffer()), instance.net.genesis);
      }
    });
  })
);
