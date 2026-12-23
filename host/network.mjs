// Starts a local network as real processes: four validators and one hub.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Engine, makeGenesis, parseGenesis, same } from '../web/world.mjs';

const here = (f) => fileURLToPath(new URL(f, import.meta.url));

/** Two spawns, eight gems and mirrored walls, so neither corner has an advantage. */
export const DEFAULT_MAP = (() => {
  const rows = ['2..4....', '.1..1.4.', '...4..1.', '4....1..', '..1....4', '.1..4...', '.4.1..1.', '....4..3'];
  const tile = { '.': 0, 1: 1, 2: 2, 3: 3, 4: 4 };
  return new Uint8Array([...Buffer.from('GEM1'), ...rows.join('').split('').map((c) => tile[c])]);
})();

/** Block interval of a new network. Limits counted in blocks last four times as long as at 500 ms. */
export const DEFAULT_EPOCH_MS = 2000;

/**
 * Writes keys, genesis and configs into `dir`, or reuses what is there. `epochMs` applies only to
 * a new network: genesis fixes it, and every process reads it from there.
 */
export function prepare({ dir, port = 7100, epochMs = DEFAULT_EPOCH_MS, tickMs = 100 }) {
  if (!Number.isInteger(port) || port < 1 || port > 65531) throw Error('PORT must leave room for four adjacent validators');
  fs.mkdirSync(dir, { recursive: true });
  const file = (n) => path.join(dir, n);
  const saved = fs.existsSync(file('genesis.bin')) && parseGenesis(fs.readFileSync(file('genesis.bin')));
  const seedFor = (n) => {
    if (!saved && !fs.existsSync(file(`${n}.seed`))) fs.writeFileSync(file(`${n}.seed`), randomBytes(32), { mode: 0o600 });
    return new Uint8Array(fs.readFileSync(file(`${n}.seed`)));
  };
  const wasmFile = here('../world.wasm');
  const wasm = fs.readFileSync(wasmFile);
  const artifact = createHash('sha256').update(wasm).digest();
  if (saved && !same(saved.artifact, artifact)) throw Error('world.wasm does not match genesis. Use the original module or a new data directory.');
  const engine = new Engine(new WebAssembly.Module(wasm));
  const names = [0, 1, 2, 3].map((i) => `validator-${i}`);
  if (saved) {
    const keys = [...saved.validators, saved.grants[0]?.key];
    if (saved.validators.length !== names.length || saved.grants.length !== 1) throw Error('unexpected local network configuration');
    [...names, 'hub'].forEach((name, i) => {
      const seed = seedFor(name);
      if (seed.length !== 32 || !same(engine.public(seed), keys[i])) throw Error(name + ' key differs from genesis');
    });
    engine.nodeNew(fs.readFileSync(file('genesis.bin')));
  } else {
    fs.writeFileSync(file('genesis.bin'), makeGenesis({
      name: 'worldchain-local', artifact, registry: createHash('sha256').update('wc/registry\0').update(engine.call(1)).digest(), epochMs,
      validators: names.map((n) => engine.public(seedFor(n))), grants: [{ key: engine.public(seedFor('hub')), name: 'hub', credits: 1000 }],
    }));
  }
  fs.writeFileSync(file('map.bin'), DEFAULT_MAP);
  const urls = names.map((_, i) => `http://127.0.0.1:${port + 1 + i}`);
  const common = { origin: `http://127.0.0.1:${port}`, genesis: file('genesis.bin'), wasm: wasmFile };
  names.forEach((n, i) => fs.writeFileSync(file(`${n}.json`), JSON.stringify({ ...common, index: i, port: port + 1 + i, peers: urls.filter((_, j) => j !== i), dir: file(n), seed: file(`${n}.seed`) }, null, 2)));
  fs.writeFileSync(file('hub.json'), JSON.stringify({ ...common, port, peers: urls, dir: file('hub'), seed: file('hub.seed'), map: file('map.bin'), tickMs }, null, 2));
  return { hub: `http://127.0.0.1:${port}`, validators: urls, genesis: new Uint8Array(fs.readFileSync(file('genesis.bin'))), engine, dir };
}

/** Starts one process and resolves once it listens. `name` is `hub` or `validator-<n>`. */
export function launch(net, name, { quiet = false } = {}) {
  const script = here(name === 'hub' ? './hub.mjs' : './validator.mjs');
  const child = spawn(process.execPath, [script, path.join(net.dir, `${name}.json`)], { stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((ok, no) => {
    child.once('error', no);
    child.once('exit', (c) => no(new Error(`${name} exited with ${c}`)));
    child.stdout.on('data', (d) => { if (!quiet) process.stdout.write(d); if (String(d).includes('listening')) ok(child); });
  });
}

/** Stops a process the hard way, as a crash would. */
export const kill = (child) => new Promise((ok) => { if (child.exitCode !== null || child.signalCode) return ok(); child.once('exit', ok); child.kill('SIGKILL'); });
