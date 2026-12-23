// Real operator CLI, five private directories and two independent, verifying game clients.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { kill } from '../host/network.mjs';
import { Client } from '../web/client.mjs';
import { Engine, hex, parseGenesis } from '../web/world.mjs';
import { deploy, published } from '../web/catalog.mjs';
import { play, until } from './harness.mjs';
import { MAP } from './ref.mjs';

const cli = fileURLToPath(new URL('../host/devnet.mjs', import.meta.url));
const roles = ['v0', 'v1', 'v2', 'v3', 'hub'];
const validators = [24471, 24472, 24473, 24474].map(port => 'https://127.0.0.1:' + port);
const hub = 'https://localhost:24470';
const origins = [...validators, hub];
const run = (...args) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 5000 }).trim();
function refused(reason, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 1, args[0] + ' must refuse promptly');
  assert.match(result.stderr, reason);
}

async function get(origin, path) {
  const r = await fetch(origin + path, { signal: AbortSignal.timeout(3000), redirect: 'error' });
  assert.equal(r.status, 200, origin + path);
  return path === '/health' || path === '/view' || path === '/info' ? r.json() : new Uint8Array(await r.arrayBuffer());
}

async function exercise() {
  refused(/canonical HTTPS origin/, 'keygen', 'bad', 'v0', 'https://bad_host.example');
  assert.equal(fs.existsSync('bad'),false);
  const records = roles.map((role, i) => JSON.parse(run('keygen', role, role, origins[i])));
  for (const role of roles) assert.equal(fs.statSync(role + '/private.seed').mode & 0o777, 0o600);
  const files = roles.map(role => role + '/public.json');
  refused(/four validators/, 'manifest', 'invalid.json', ...files.slice(0, 4), files[0]);
  const pin = run('manifest', 'network.json', ...files.reverse());
  const network = JSON.parse(fs.readFileSync('network.json', 'utf8'));
  assert.deepEqual(network.members, records);
  assert.equal(network.chain, pin);
  const altered = structuredClone(network);
  altered.members[0].origin = 'https://localhost:24471';
  fs.writeFileSync('altered.json', JSON.stringify(altered));
  refused(/Wrong network chain/, 'init', 'v0', 'altered.json', pin);
  fs.renameSync('v0/public.json', 'v0/original.json');
  fs.copyFileSync('v1/public.json', 'v0/public.json');
  refused(/Local identity differs/, 'init', 'v0', 'network.json', pin);
  fs.renameSync('v0/original.json', 'v0/public.json');
  const wrong = '0'.repeat(64);
  const start = (role, id = pin) => ['start', role, id, 'server.pem', 'server.key'];
  for (const role of roles) {
    refused(/Wrong chain pin/, 'init', role, 'network.json', wrong);
    run('init', role, 'network.json', pin);
    refused(/Wrong chain pin/, ...start(role, wrong));
  }
  for (const file of ['v0/state/node.bin', 'v0/state/journal.bin']) {
    fs.renameSync(file, file + '.saved');
    refused(/Missing vote history/, ...start('v0'));
    fs.renameSync(file + '.saved', file);
  }

  const nodes = new Map(), players = [];
  let stop;
  async function up(role) {
    const child = spawn(process.execPath, [cli, ...start(role)], { stdio: ['ignore', 'pipe', 'inherit'] });
    nodes.set(role, child);
    let output = '';
    child.stdout.on('data', data => { output += data; });
    await until(role + ' listening', () => {
      assert.equal(child.exitCode, null, role + ' exited before listening');
      return output.includes('listening');
    });
  }
  try {
    await Promise.all(roles.map(up));
    refused(/already in use/, ...start('v0'));
    const health = () => Promise.all(origins.map(origin => get(origin, '/health')));
    for (const row of await health()) assert.equal(row.chain, pin);
    const info = await get(hub, '/info');
    assert.deepEqual(info.peers, validators);
    assert.equal(info.chain, pin);
    for (const [i, origin] of origins.entries()) {
      if (i < 4) assert.equal((await get(origin, '/view')).index, i);
      assert.equal(hex(await get(origin, '/genesis')), network.genesis);
    }
    for (const origin of [hub, validators[0]]) {
      const genesis = await get(origin, '/genesis');
      const engine = await Engine.load(await get(origin, '/world.wasm'), genesis);
      const g = parseGenesis(genesis);
      assert.deepEqual([...g.validators, g.grants[0].key].map(hex), records.map(r => r.key));
      const c = new Client({ engine, genesis, seed: randomBytes(32), hub, validators });
      players.push(c);
      await c.start();
      assert.equal(hex(c.chain), pin);
    }
    const [a, b] = players;
    a.join('Ann'); b.join('Bob');
    await until('both players and the hub', () => players.every(c => c.me && c.final.maps.length), 30_000);
    const { publisher, digest } = await deploy(a, MAP);
    const game = await until('verified publication', () => published(b, publisher, digest) && published(a, publisher, digest), 25_000);
    assert.deepEqual(await b.content(b.final.maps.find(m => m.entity === game).row), MAP);
    await Promise.all(players.map(c => c.queue(game)));
    await until('both seats', () => a.match && b.match, 30_000);
    const id = a.match.id;
    assert.equal(b.match.id, id);
    assert.equal(a.final.leases.find(l => l.entity === a.match.lease).map, game);
    stop = play(a, b);
    await until('signed ticks', () => players.every(c => c.match?.view.tick >= 3));
    await kill(nodes.get('v3'));
    assert.equal(nodes.get('v3').signalCode, 'SIGKILL');
    const height = a.height;
    await until('settlement with one validator offline', () => a.last && b.last, 40_000);
    stop();
    for (const c of players) {
      assert.equal(c.last.id, id);
      assert.equal(c.last.outcome, 'settled');
      assert.equal(c.me.lease, null);
      assert.equal(c.me.points, c.last.gems[c.last.seat]);
      assert.ok(c.height > height);
    }
    assert.deepEqual(a.last.gems, b.last.gems);

    await up('v3');
    await until('all five nodes and both clients on the settled root', async () => {
      const rows = await health();
      return [...players.map(c => ({ height: c.height, hash: hex(c.raw.hash), state: hex(c.engine.roots(c.raw.final).state) })), ...rows]
        .every(row => row.height === rows[0].height && row.hash === rows[0].hash && row.state === rows[0].state);
    }, 30_000);
    const recovered = await get(validators[3], '/view');
    assert.equal(recovered.journal, recovered.height);
    assert.ok(recovered.height > height);
  } finally {
    stop?.();
    for (const c of players) c.stop();
    await Promise.all([...nodes.values()].map(kill));
  }
}

if (process.argv[2] === '--exercise') {
  await exercise();
} else test('pinned HTTPS devnet deploys, plays and settles through validator loss, then recovers', async () => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'wc-devnet-'));
  const ssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
  try {
    const key = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
    ssl('req', '-x509', ...key, '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '1', '-subj', '/CN=Test CA',
      '-addext', 'basicConstraints=critical,CA:TRUE');
    ssl('req', '-new', ...key, '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=localhost');
    fs.writeFileSync(join(dir, 'cert.ext'), 'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n');
    ssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial',
      '-out', 'server.pem', '-days', '1', '-extfile', 'cert.ext');
    // Only this child and its five local operators trust this run's CA.
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--exercise'], {
      cwd: dir, env: { NODE_EXTRA_CA_CERTS: join(dir, 'ca.pem') }, stdio: 'inherit',
    });
    const [code, signal] = await once(child, 'exit');
    assert.equal(code, 0, signal ?? 'devnet CLI exercise failed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
