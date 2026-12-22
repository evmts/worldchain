import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { prepare } from '../host/network.mjs';

test('restoring a network respects genesis and never regenerates a missing identity', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-boot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name) => path.join(dir, name);
  const { genesis } = prepare({ dir, epochMs: 300 });
  assert.deepEqual(prepare({ dir }).genesis, genesis);
  assert.equal(JSON.parse(fs.readFileSync(file('hub.json'))).epochMs, 300);
  const altered = genesis.slice();
  altered[4 + Buffer.from(genesis).readUInt32LE(0)] ^= 1;
  fs.writeFileSync(file('genesis.bin'), altered);
  assert.throws(() => prepare({ dir }), /does not match genesis/);
  fs.writeFileSync(file('genesis.bin'), genesis);
  fs.copyFileSync(file('hub.seed'), file('validator-3.seed'));
  assert.throws(() => prepare({ dir }), /validator-3 key differs/);
  fs.unlinkSync(file('validator-3.seed'));
  assert.throws(() => prepare({ dir }), /ENOENT/);
  assert.equal(fs.existsSync(file('validator-3.seed')), false);
});

test('the demo CLI restarts its four validators and accepts only its browser origin', { timeout: 30_000 }, async (t) => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hub = 'http://127.0.0.1:7310';
  let chain;
  for (let i = 0; i < 2; i++) {
    const child = spawn(process.execPath, ['host/demo.mjs', dir], {
      env: { ...process.env, PORT: '7310' }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    const done = once(child, 'exit');
    try {
      let text = '';
      for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
        text += chunk;
        if (text.includes('/#auto=bob')) break;
      }
      const id = text.match(/chain +(\w{64})/)[1];
      if (chain) assert.equal(id, chain);
      chain = id;
      for (let port = 7310; port <= 7314; port++) {
        const url = `http://127.0.0.1:${port}/genesis`;
        const res = await fetch(url, { headers: { origin: hub } });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('access-control-allow-origin'), hub);
        assert.equal((await fetch(url, { headers: { origin: 'https://example.invalid' } })).status, 403);
      }
    } finally {
      child.kill('SIGTERM');
      assert.deepEqual(await done, [0, null]);
    }
  }
});
