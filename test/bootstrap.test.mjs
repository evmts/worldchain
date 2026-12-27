import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { reserveNetwork } from './network-ports.mjs';
import { prepare } from '../host/network.mjs';
import { CONSENSUS, parseGenesis } from '../web/world.mjs';

test('restoring a network respects genesis and never regenerates a missing identity', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-boot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name) => path.join(dir, name);
  const { genesis } = prepare({ dir, epochMs: 300 });
  assert.deepEqual(prepare({ dir }).genesis, genesis);
  // Reopening with another interval changes nothing, and no config carries a second copy of it.
  assert.deepEqual(prepare({ dir, epochMs: 700 }).genesis, genesis);
  assert.equal(parseGenesis(genesis).epochMs, 300);
  for (const name of ['hub', 'validator-0', 'validator-3']) assert.equal('epochMs' in JSON.parse(fs.readFileSync(file(`${name}.json`))), false);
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

test('a new network runs consensus 3 with a block every two seconds', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-boot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { epochMs, consensus } = parseGenesis(prepare({ dir }).genesis);
  assert.deepEqual([epochMs, consensus, CONSENSUS], [2000, 3, 3]);
});

test('the demo CLI restarts its four validators and accepts only its browser origin', { timeout: 30_000 }, async (t) => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { port: base, release } = await reserveNetwork(7310);
  t.after(release);
  const hub = 'http://127.0.0.1:' + base;
  let chain;
  for (let i = 0; i < 2; i++) {
    const child = spawn(process.execPath, ['host/demo.mjs', dir], {
      env: { ...process.env, PORT: String(base) }, stdio: ['ignore', 'pipe', 'inherit'],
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
      for (let port = base; port <= base + 4; port++) {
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
