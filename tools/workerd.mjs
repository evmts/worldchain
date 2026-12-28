// Runs the cloud Worker on Cloudflare's own runtime. Wrangler is only needed to deploy.
// Settings come from wrangler.jsonc and storage keeps Wrangler's layout, so either tool can resume
// the other's network. See ../docs/devnet.md.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const text = JSON.stringify; // Also quotes a Cap'n Proto string.
const file = name => 'embed ' + text(path.resolve(root, name));
const list = items => '[\n    ' + items.join(',\n    ') + ' ]';

const deployed = () => JSON.parse(readFileSync(path.join(root, 'wrangler.jsonc'), 'utf8'));

/** Every setting that `config` applies, or that only concerns a deployment. */
const SETTINGS = {
  '': ['name', 'main', 'compatibility_date', 'compatibility_flags', 'assets', 'durable_objects', 'migrations', 'vars', 'workers_dev', 'preview_urls'],
  'assets.': ['directory', 'binding', 'run_worker_first'],
  'durable_objects.': ['bindings'],
  'durable_objects.bindings.': ['name', 'class_name'],
  'migrations.': ['tag', 'new_sqlite_classes'],
};

/** Fails rather than run a different Worker from the one that is deployed. */
function check(settings) {
  const { assets, durable_objects, migrations } = settings;
  const parts = [['', settings], ['assets.', assets], ['durable_objects.', durable_objects],
    ...durable_objects.bindings.map(b => ['durable_objects.bindings.', b]), ...migrations.map(m => ['migrations.', m])];
  const unknown = parts.flatMap(([at, part]) => Object.keys(part).filter(k => !SETTINGS[at].includes(k)).map(k => at + k));
  if (assets.run_worker_first !== true) unknown.push('assets.run_worker_first other than true');
  if (unknown.length) throw Error('tools/workerd.mjs does not support ' + unknown.join(', '));
}

/** The runtime's configuration, in Cap'n Proto text. `local` skips the invitation on loopback. */
export function config({ port, state, local = false, tls, settings = deployed() }) {
  check(settings);
  const { name, main, compatibility_date, compatibility_flags, assets, durable_objects, migrations, vars } = settings;
  const sources = ['cloud', 'host', 'web'].flatMap(dir => readdirSync(path.join(root, dir))
    .filter(f => f.endsWith('.mjs')).sort().map(f => dir + '/' + f)).filter(f => f !== main);
  const modules = [main, '.cloud/build.mjs', ...sources].map(f => `(name = ${text(f)}, esModule = ${file(f)})`);
  const env = Object.entries({ ...vars, ...local && { LOCAL: 'true' } });
  const sql = migrations.flatMap(m => m.new_sqlite_classes ?? []);
  const objects = durable_objects.bindings;
  const keys = tls && `https = (tlsOptions = (keypair = (privateKey = ${file(tls.key)}, certificateChain = ${file(tls.cert)})))`;
  return `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  sockets = [ (name = "main", address = ${text('127.0.0.1:' + port)}, service = "worker", ${keys || 'http = ()'}) ],
  services = [
    (name = "worker", worker = .worker),
    (name = "assets", worker = .assets),
    (name = "files", disk = ${text(path.resolve(root, assets.directory))}),
    (name = "state", disk = (path = ${text(path.resolve(root, state, 'v3/do'))}, writable = true)) ] );
const worker :Workerd.Worker = (
  compatibilityDate = ${text(compatibility_date)},
  compatibilityFlags = ${text(compatibility_flags)},
  modules = ${list([...modules, `(name = "world.wasm", wasm = ${file('world.wasm')})`])},
  bindings = ${list([
    ...env.map(([k, v]) => `(name = ${text(k)}, text = ${text(v)})`),
    '(name = "PLAYTEST_PASSWORD", fromEnvironment = "PLAYTEST_PASSWORD")',
    ...objects.map(o => `(name = ${text(o.name)}, durableObjectNamespace = ${text(o.class_name)})`),
    `(name = ${text(assets.binding)}, service = "assets")`])},
  durableObjectNamespaces = ${list(objects.map(o => `(className = ${text(o.class_name)}, uniqueKey = ${text(name + '-' + o.class_name)}, enableSql = ${sql.includes(o.class_name)})`))},
  durableObjectStorage = (localDisk = "state") );
const assets :Workerd.Worker = (
  compatibilityDate = ${text(compatibility_date)},
  modules = [ (name = "assets.mjs", esModule = ${file('tools/assets.mjs')}) ],
  bindings = [ (name = "FILES", service = "files") ] );
`;
}

/** The native executable. The package's `workerd` command can be a script that would outlive a kill. */
function runtime() {
  for (const dir of process.env.PATH.split(path.delimiter)) {
    try { return createRequire(realpathSync(path.join(dir, 'workerd')))('workerd').default; } catch { /* Not here. */ }
  }
  throw Error('workerd is not installed. Use npm run cloud:local or npm run cloud:test');
}

/** Starts the staged Worker. The child's fourth stream reports when it is listening. */
export function start({ env = process.env, stdio = 'inherit', flags = [], ...options }) {
  const state = path.resolve(root, options.state), target = path.join(state, 'workerd.capnp');
  mkdirSync(path.join(state, 'v3/do'), { recursive: true });
  writeFileSync(target, config(options));
  return spawn(runtime(), ['serve', '--import-path=/', '--control-fd=3', ...flags, target], { env, stdio: ['ignore', stdio, stdio, 'pipe'] });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 8787);
  const child = start({ port, state: '.wrangler/state', local: true, flags: ['--watch'] });
  let stopped = false;
  child.stdio[3].on('data', () => console.log(`Ready on http://localhost:${port}/`));
  // Every write a player saw is already durable. Wrangler stops the runtime in the same way.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { stopped = true; child.kill('SIGKILL'); });
  child.on('exit', (code, signal) => process.exit(stopped || signal === 'SIGINT' ? 0 : code ?? 1));
}
