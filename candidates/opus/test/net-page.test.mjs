import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { boot, until } from './harness.mjs';

test('two pages in auto mode join, play and settle', { timeout: 45_000 }, () => boot(7240, async ({ net }) => {
  const said = [{}, {}];
  const pages = ['ann', 'bob'].map((name, i) => {
    const w = new Worker(new URL('./page.mjs', import.meta.url), { workerData: { origin: net.hub, url: `${net.hub}/#auto=${name}` } });
    w.on('message', (m) => { said[i] = m; }).on('error', (e) => { said[i] = { error: e }; });
    return w;
  });
  try {
    await until('both pages to settle', () => { for (const s of said) if (s.error) throw s.error; return said.every((s) => s.phase === 'settled'); }, 30_000);
    assert.deepEqual(said[0].last.gems, said[1].last.gems);
    assert.match(said[0].status, /Last match settled/);
  } finally { await Promise.all(pages.map((p) => p.terminate())); }
  for (const f of ['/', '/ui.mjs', '/client.mjs', '/runtime.mjs', '/world.mjs', '/world.wasm']) assert.equal((await fetch(net.hub + f)).status, 200, f);
}));
