// Boots the whole system as separate processes on loopback, for the net-*.test.mjs files.
// The clients are the browser's client.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { reserveNetwork } from './network-ports.mjs';
import { hex } from '../web/world.mjs';
import { Client, bot } from '../web/client.mjs';
import { kill, launch, prepare } from '../host/network.mjs';

export const EPOCH = 100, TICK = 25;

export async function until(what, f, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const v = await f();
    if (v) return v;
    await new Promise((ok) => setTimeout(ok, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

export async function boot(slot, f, { epochMs = EPOCH, tickMs = TICK } = {}) {
  const reservation = await reserveNetwork(slot);
  let dir;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-net-'));
    const net = prepare({ dir, port: reservation.port, epochMs, tickMs });
    await runNetwork(net, f);
  } finally {
    reservation.release();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function runNetwork(net, f) {
  const procs = {};
  const up = async (n) => { procs[n] = await launch(net, n, { quiet: true }); };
  const down = (n) => kill(procs[n]);
  const clients = [];
  const player = async (name, opts = {}) => {
    const c = new Client({ engine: net.engine, genesis: net.genesis, seed: new Uint8Array(randomBytes(32)), hub: net.hub, validators: net.validators, ...opts });
    clients.push(c);
    await c.start();
    if (name) { c.join(name); await until(`${name} to join`, () => c.me); }
    return c;
  };
  const view = async (i) => (await fetch(`${net.validators[i]}/view`)).json();
  try {
    // Wait until all children are accounted for before cleanup on a failed start.
    const started = await Promise.allSettled(['validator-0', 'validator-1', 'validator-2', 'validator-3'].map(up));
    const failed = started.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    await up('hub');
    await f({ net, up, down, player, view });
  } finally {
    clients.forEach((c) => c.stop());
    await Promise.all(Object.values(procs).map(kill));
  }
}

export const play = (...cs) => {
  const timer = setInterval(()=>cs.forEach(bot),8);
  return ()=>clearInterval(timer);
};
export const matched = async (a, b) => { await until('the map', () => a.final.maps.length && b.final.maps.length); await Promise.all([a.queue(), b.queue()]); await until('a match', () => a.match && b.match); };
export const settledState = async (net, view, c) => {
  // Every replica that is up reports the same root at the same final height.
  await until('one state root everywhere', async () => {
    const vs = await Promise.all([0, 1, 2, 3].map((i) => view(i).catch(() => null)));
    const mine = hex(net.engine.roots(c.raw.final).state);
    return vs.filter(Boolean).every((v) => v.height === c.height && v.state === mine) && vs.filter(Boolean).length >= 3;
  });
};
