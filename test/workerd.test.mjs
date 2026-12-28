// The local runtime must run the Worker that wrangler.jsonc deploys, and only `local` may skip the invitation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { config } from '../tools/workerd.mjs';

const wrangler = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
const options = { port: 24690, state: '.cloud/test-state' };

test('the invitation is skipped only on request, and the password never reaches the file', () => {
  process.env.PLAYTEST_PASSWORD = 'correct-horse';
  const tls = { key: '/lab/server.key', cert: '/lab/server.pem' };
  for (const o of [{}, { tls }, { local: false }]) assert.ok(!config({ ...options, ...o }).includes('LOCAL'));
  assert.match(config({ ...options, local: true }), /\(name = "LOCAL", text = "true"\)/);
  const invite = config({ ...options, tls });
  assert.match(invite, /https = \(tlsOptions = \(keypair = \(privateKey = embed "\/lab\/server\.key", certificateChain = embed "\/lab\/server\.pem"\)\)\)/);
  assert.ok(!invite.includes('http = ()') && !invite.includes('correct-horse'));
  delete process.env.PLAYTEST_PASSWORD;
});

test('the runtime binds loopback and takes the deployed settings', () => {
  const text = config(options);
  assert.deepEqual(text.match(/address = "[^"]*"/g), ['address = "127.0.0.1:24690"']);
  assert.ok(text.includes(`compatibilityDate = "${wrangler.compatibility_date}"`));
  for (const [k, v] of Object.entries(wrangler.vars)) assert.ok(text.includes(`(name = "${k}", text = "${v}")`));
  for (const { name, class_name } of wrangler.durable_objects.bindings) {
    assert.ok(text.includes(`(name = "${name}", durableObjectNamespace = "${class_name}")`));
    assert.ok(text.includes(`(className = "${class_name}", uniqueKey = "${wrangler.name}-${class_name}", enableSql = true)`));
  }
  assert.equal(text.match(/esModule = embed "[^"]*"/g)[0].endsWith(`/${wrangler.main}"`), true); // The first module is the entry point.
});

test('a setting the local runtime would ignore stops it, at any depth', () => {
  const refuses = (change, name) => {
    const settings = structuredClone(wrangler);
    change(settings);
    assert.throws(() => config({ ...options, settings }), { message: 'tools/workerd.mjs does not support ' + name });
  };
  refuses(s => { s.kv_namespaces = []; }, 'kv_namespaces');
  refuses(s => { s.assets.not_found_handling = '404-page'; }, 'assets.not_found_handling');
  refuses(s => { s.durable_objects.bindings[0].script_name = 'other'; }, 'durable_objects.bindings.script_name');
  refuses(s => { s.migrations.push({ tag: 'v2', renamed_classes: [] }); }, 'migrations.renamed_classes');
  for (const value of [undefined, false, ['/api/*']]) {
    refuses(s => { s.assets.run_worker_first = value; }, 'assets.run_worker_first other than true');
  }
});
