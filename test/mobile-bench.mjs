// Four processes vote. Two players play. A separate, non-playing client verifies
// the result using the browser SDK and reports its own loopback HTTP traffic.
// The observer process reads the engine and genesis locally before the timer.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { Client } from '../web/client.mjs';
import { Engine, hex, parseGenesis } from '../web/world.mjs';
import { DEFAULT_EPOCH_MS } from '../host/network.mjs';
import { boot, matched, play, until } from './harness.mjs';

if (process.send) {
  const [, , dir, hub, ...validators] = process.argv;
  const genesis = readFileSync(dir + '/genesis.bin');
  const wasm = readFileSync(new URL('../world.wasm', import.meta.url));
  const engine = await Engine.load(wasm, genesis);
  const heads = new Map();
  const observer = new Client({ engine, genesis, hub, validators, seed: randomBytes(32),
    onChange: c => { if (c.raw) heads.set(c.height, hex(c.raw.hash)); } });
  const sockets = new Set();
  let requests = 0;
  channel('undici:client:sendHeaders').subscribe(({ socket }) => { requests++; sockets.add(socket); });
  const start = performance.now();
  await observer.start();
  process.send('ready');
  try {
    const [target] = await once(process, 'message', { signal: AbortSignal.timeout(90_000) });
    await until('observer to execute the settled block', () => observer.height >= target.height, 30000);
    const ms = performance.now() - start;
    const bytes = [...sockets].reduce((n, s) => n + s.bytesRead + s.bytesWritten, 0);
    assert.ok(bytes && observer.final.players.find(p => p.hub)?.hub.settled === 1);
    assert.equal(heads.get(target.height), target.hash);
    console.log(JSON.stringify({ runtime: process.version, arch: process.arch, os: process.platform,
      epochMs: parseGenesis(genesis).epochMs, wasmBytes: wasm.length, height: observer.height,
      elapsedMs: Math.round(ms), requests, httpBytes: bytes, bytesPerSecond: Math.round(1000 * bytes / ms),
      observerBytes: observer.node.state.length, peakProcessKiB: process.resourceUsage().maxRSS }, null, 2));
  } finally { observer.stop(); process.disconnect(); }
} else {
  await boot(23820, async ({ net, player, view }) => {
    const child = fork(new URL(import.meta.url), [net.dir, net.hub, ...net.validators]);
    const ended = once(child, 'exit');
    try {
      await once(child, 'message', { signal: AbortSignal.timeout(15000) });
      const [a, b] = await Promise.all([player('ann'), player('bob')]);
      await matched(a, b);
      const stop = play(a, b);
      try { await until('settlement', () => a.last && b.last, 30_000); } finally { stop(); }
      assert.equal(a.last.outcome, 'settled');
      const tip = await until('validator to see settlement', async () => {
        const v = await view(0);
        return v.height === a.height && v;
      });
      child.send(tip);
      assert.equal((await ended)[0], 0);
    } finally { if (child.exitCode === null) child.kill(); }
  }, { epochMs: DEFAULT_EPOCH_MS, tickMs: 100 });
}
