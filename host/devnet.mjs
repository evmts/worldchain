// Offline operator setup. Only public.json is exchanged. Bind identities and
// endpoints once, then use the same pinned chain id on every subsequent boot.
import fs from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isIP } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { Engine, hex, unhex, makeGenesis, same } from '../web/world.mjs';
import { ChainNode } from './node.mjs';
import { DEFAULT_MAP, DEFAULT_EPOCH_MS } from './defaults.mjs';
import { startValidator } from './validator.mjs';
import { Hub } from './hub.mjs';
import { serve, secure } from './http.mjs';

const roles = ['v0', 'v1', 'v2', 'v3', 'hub'];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, data) => fs.writeFileSync(file, data, { mode: 0o600, flag: 'wx', flush: true });
const encode = obj => JSON.stringify(obj, null, 2) + '\n';
const need = (ok, message) => { if (!ok) throw Error(message); };
const wasm = new Uint8Array(fs.readFileSync(new URL('../world.wasm', import.meta.url)));
const engine = new Engine(new WebAssembly.Module(wasm));

function identity({ role, origin, key }) {
  need(roles.includes(role), 'Unknown role. Choose v0, v1, v2, v3 or hub');
  const url = new URL(secure('operator origin',origin));
  need(url.protocol === 'https:' && url.origin === origin && url.port !== '0' &&
    !url.hostname.includes('*') && !url.hostname.endsWith('.'), 'Expected a canonical HTTPS origin');
  need(role !== 'hub' || !(isIP(url.hostname) || url.hostname.startsWith('[')), 'Hub requires a DNS name for passkeys');
  need(typeof key === 'string' && /^[a-f0-9]{64}$/.test(key) && !/^0+$/.test(key), 'Invalid public key');
  return { role, origin, key };
}

export function keygen(dir, role, origin) {
  const seed = randomBytes(32);
  const record = identity({ role, origin, key: hex(engine.public(seed)) });
  fs.mkdirSync(dir, { mode: 0o700 });
  write(join(dir, '.gitignore'), '*\n');
  write(join(dir, 'private.seed'), seed);
  write(join(dir, 'public.json'), encode(record));
  return record;
}

export function manifest(records) {
  const members = records.map(identity).sort((a,b) => roles.indexOf(a.role) - roles.indexOf(b.role));
  need(members.length === 5 && roles.every((r,i) => members[i].role === r), 'Expected four validators and one hub');
  for (const k of ['key','origin']) need(new Set(members.map(m => m[k])).size === 5, 'Duplicate ' + k);
  const artifact = digest(wasm);
  const genesis = makeGenesis({
    name: digest(JSON.stringify(members)).slice(0, 32), artifact: unhex(artifact),
    registry: createHash('sha256').update('wc/registry\0').update(engine.call(1)).digest(),
    epochMs: DEFAULT_EPOCH_MS, validators: members.slice(0,4).map(m => unhex(m.key)),
    grants: [{ key: unhex(members[4].key), name: 'hub', credits: 10000 }],
  });
  const chain = hex(engine.nodeView(engine.nodeNew(genesis)).chain);
  return { version: 1, members, artifact, chain, genesis: hex(genesis) };
}

export function verify(record, pin) {
  const expected = manifest(record.members);
  for (const field of ['version','artifact','chain','genesis']) need(expected[field] === record[field], 'Wrong network ' + field);
  need(expected.chain === pin, 'Wrong chain pin');
  return expected;
}

function open(dir, network, pin) {
  const m = verify(network, pin);
  const seedFile = join(dir, 'private.seed');
  const stat = fs.lstatSync(seedFile);
  need(stat.isFile() && !(stat.mode & 0o077) && stat.size === 32, 'Signing seed requires 32 private bytes and mode 0600');
  const seed = new Uint8Array(fs.readFileSync(seedFile));
  const index = m.members.findIndex(x => same(engine.public(seed), unhex(x.key)));
  need(index >= 0 && encode(m.members[index]) === encode(identity(json(join(dir, 'public.json')))), 'Local identity differs from manifest');
  const genesis = unhex(m.genesis);
  const state = join(dir, 'state');
  const nodeDir = index === 4 ? join(state, 'chain') : state;
  return { m, genesis, seed, index, state, nodeDir };
}

export function bind(dir, network, pin) {
  const { genesis, seed, index, nodeDir } = open(dir, network, pin);
  // No automatic reinitialization if an old signer loses its vote record.
  write(join(dir, 'bound'), pin);
  const node = new ChainNode({ engine, genesis, dir: nodeDir, ...(index === 4 ? {} : { me: index, seed }) });
  node.close();
  write(join(dir, 'network.json'), encode(verify(network, pin)));
}

// The SQLite write lock lasts until exit, including an abrupt process death.
// Never run a copy of the same signer directory on another machine.
let lock;
async function run(dir, pin, cert, key, host = '127.0.0.1') {
  need(isIP(host), 'Bind address must be an IP');
  need(fs.readFileSync(join(dir,'bound'),'utf8') === pin, 'Wrong chain pin');
  const {m, genesis, seed, index, state, nodeDir} = open(dir, json(join(dir,'network.json')), pin);
  lock = new DatabaseSync(join(dir, 'writer.sqlite'));
  try { lock.exec('BEGIN IMMEDIATE'); } catch { throw Error('Signer directory already in use'); }
  for (const name of ['node.bin', 'journal.bin']) need(fs.existsSync(join(nodeDir,name)), 'Missing vote history. Retire this identity');
  const origin = m.members[4].origin, own = m.members[index].origin;
  const port = Number(new URL(own).port || 443);
  const validators = m.members.slice(0,4).map(m => m.origin);
  const devnet = { host, origin: own, validators, tls: { cert: resolve(cert), key: resolve(key) } };
  const common = { genesis, wasm, origin, port, devnet };
  if (index !== 4) {
    const node = new ChainNode({engine, genesis, seed, dir: state, me: index});
    return startValidator({ ...common, engine, node, index, peers: validators.filter(x => x !== own) });
  }
  const hub = new Hub({engine, genesis, seed, dir: state, peers: validators, map: DEFAULT_MAP, bond: 5000});
  await serve({ ...common, runtime: hub.runtime, routes: (...args) => hub.route(...args) });
  hub.start();
  console.log('hub listening on ' + own + '/#chain=' + pin);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, dir, ...args] = process.argv.slice(2);
  try {
    if (command === 'keygen' && args.length === 2) console.log(encode(keygen(dir,...args)));
    else if (command === 'manifest' && args.length === 5) {
      const m = manifest(args.map(json));
      write(dir, encode(m));
      console.log(m.chain);
    } else if (command === 'init' && args.length === 2) bind(dir, json(args[0]), args[1]);
    else if (command === 'start' && [3,4].includes(args.length)) await run(dir,...args);
    else throw Error('See docs/devnet.md for keygen, manifest, init and start');
  } catch (err) {
    console.error('Devnet ' + command + ' failed:', err.message);
    process.exitCode = 1;
  }
}
