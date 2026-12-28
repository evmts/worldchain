// HTTPS between machines, on loopback with a throwaway CA. Ports 24450 to 24455.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { serve } from '../host/http.mjs';
import { ChainNode } from '../host/node.mjs';
import { Runtime } from '../web/runtime.mjs';
import { Tx, hex, makeGenesis, name16, txMessage, u8 } from '../web/world.mjs';
import * as ref from './ref.mjs';
import { artifact, engine, wasm } from './solo.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-tls-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const at = (f) => path.join(dir, f);
const openssl = (...a) => execFileSync('openssl', a, { stdio: 'pipe' });
const EC = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
openssl('req', '-x509', ...EC, '-days', '2', '-subj', '/CN=lab', '-keyout', at('ca.key'), '-out', at('ca.pem'));
function issue(name, san) {
  openssl('req', ...EC, '-subj', `/CN=${name}`, '-keyout', at(`${name}.key`), '-out', at(`${name}.csr`));
  fs.writeFileSync(at(`${name}.ext`), `subjectAltName=${san}\n`);
  openssl('x509', '-req', '-in', at(`${name}.csr`), '-CA', at('ca.pem'), '-CAkey', at('ca.key'), '-CAcreateserial', '-days', '2', '-extfile', at(`${name}.ext`), '-out', at(`${name}.pem`));
  return { cert: at(`${name}.pem`), key: at(`${name}.key`) };
}
const cert = issue('node', 'DNS:localhost'), other = issue('other', 'DNS:other.example');
const ca = fs.readFileSync(at('ca.pem'), 'utf8');
const trusted = tls.getCACertificates('default');

const url = (i) => `https://localhost:${24450 + i}`;
const HUB = url(0), VALIDATORS = [1, 2, 3, 4].map(url), SPARE = url(5);
const config = (origin = VALIDATORS[0], more = {}) => ({ host: '127.0.0.1', origin, validators: VALIDATORS, tls: cert, ...more });
const quiet = { peers: [], receive: () => [] };
const close = (s) => new Promise((ok) => { s.close(ok); s.closeAllConnections(); });
const until = async (what, f, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((ok) => setTimeout(ok, 20))) { const v = await f(); if (v) return v; }
  throw new Error(`timed out waiting for ${what}`);
};
/** Sends exactly these headers, which `fetch` would not allow. */
const ask = (i, route, { method = 'GET', headers = {}, data } = {}) => new Promise((ok, no) => {
  https.request({ host: '127.0.0.1', servername: 'localhost', port: 24450 + i, path: route, method, ca, agent: false, headers: { host: `localhost:${24450 + i}`, ...headers } }, (res) => {
    const parts = [];
    res.on('data', (p) => parts.push(p)).on('error', no).on('end', () => ok({ status: res.statusCode, headers: res.headers, text: Buffer.concat(parts).toString() }));
  }).on('error', no).end(data);
});

test('an incomplete or loose devnet config never listens', async () => {
  const start = (devnet, more) => serve({ port: 24451, origin: HUB, runtime: quiet, genesis: u8(7), wasm: u8(0), devnet, ...more });
  const bad = {
    'null': [null], 'empty': [{}],
    'a wildcard bind': [config(undefined, { host: '0.0.0.0' })], 'an IPv6 wildcard': [config(undefined, { host: '::' })], 'a bind name': [config(undefined, { host: 'localhost' })],
    'no origin': [config(undefined, { origin: undefined })], 'a stranger as origin': [config(SPARE)],
    'three validators': [config(undefined, { validators: VALIDATORS.slice(1) })], 'a repeated validator': [config(undefined, { validators: [...VALIDATORS.slice(0, 3), VALIDATORS[0]] })],
    'the hub as validator': [config(undefined, { validators: [HUB, ...VALIDATORS.slice(1)] })],
    'no tls': [config(undefined, { tls: undefined })], 'no key': [config(undefined, { tls: { cert: cert.cert } })],
    'a relative path': [config(undefined, { tls: { ...cert, key: 'node.key' } })], 'PEM text for a path': [config(undefined, { tls: { ...cert, cert: ca } })],
    'a missing file': [config(undefined, { tls: { ...cert, key: at('none.key') } })], 'another key': [config(undefined, { tls: { ...cert, key: other.key } })],
    'a certificate for another name': [config(undefined, { tls: other })],
    'the default HTTP hub': [config(), { origin: undefined }], 'an HTTP peer': [config(), { runtime: { ...quiet, peers: ['http://127.0.0.1:7101'] } }], 'itself as peer': [config(), { runtime: { ...quiet, peers: [VALIDATORS[0]] } }],
  };
  for (const loose of ['http://localhost:24452', 'https://localhost:24452/', 'https://LOCALHOST:24452', 'https://a.example:443', 'https://u@a.example', 'https://*.example', "https://a;script-src'x'.example", 'https://a.example/x', 7]) {
    bad[`validator ${loose}`] = [config(undefined, { validators: [VALIDATORS[0], loose, VALIDATORS[2], VALIDATORS[3]] })];
  }
  for (const [what, args] of Object.entries(bad)) {
    await assert.rejects(async () => close(await start(...args)), (e) => !/PRIVATE KEY/.test(e.message), what);
  }
});

test('without devnet the server is loopback HTTP with its old rules', async (t) => {
  const got = [];
  const server = await serve({ port: 24455, runtime: { ...quiet, receive: (m) => { got.push([...m]); return []; } }, genesis: u8(7), wasm: u8(0) });
  t.after(() => close(server));
  assert.ok(server instanceof http.Server);
  assert.equal(server.address().address, '127.0.0.1');
  const base = 'http://127.0.0.1:24455';
  const res = await fetch(base + '/genesis', { headers: { origin: 'http://localhost:24455' } });
  assert.deepEqual([res.status, res.headers.get('access-control-allow-origin'), res.headers.get('access-control-max-age')], [200, 'http://localhost:24455', null]);
  assert.match(res.headers.get('content-security-policy'), /connect-src 'self' http:\/\/localhost:\* http:\/\/127\.0\.0\.1:\*;/);
  assert.equal((await fetch(base + '/msg', { method: 'POST', body: u8(9) })).status, 200);
  assert.deepEqual(got, [[9]]);
});

test('a devnet node answers only its own name, and only pages of the hub', async (t) => {
  const got = [];
  const server = await serve({
    port: 24451, origin: HUB, genesis: u8(7), wasm: u8(0), devnet: config(),
    runtime: { ...quiet, receive: (m) => { got.push([...m]); return []; } },
    routes: async (req, res, { pathname }) => { if (pathname === '/json') JSON.parse('{'); if (pathname === '/boom') throw new Error('secret path /var/seed'); return null; },
  });
  t.after(() => close(server));
  assert.equal(server.address().address, '127.0.0.1');

  const page = await ask(1, '/genesis', { headers: { origin: HUB } });
  assert.deepEqual([page.status, page.headers['access-control-allow-origin'], page.headers.vary], [200, HUB, 'Origin']);
  const csp = page.headers['content-security-policy'];
  assert.equal(csp.match(/connect-src ([^;]*);/)[1], ["'self'", HUB, ...VALIDATORS].join(' '));
  assert.doesNotMatch(csp, /\*|http:/);

  for (const host of ['127.0.0.1:24451', 'localhost', 'localhost:24450', 'evil.example:24451']) assert.equal((await ask(1, '/genesis', { headers: { host } })).status, 403, host);
  for (const origin of ['null', 'https://evil.example', VALIDATORS[0], 'http://localhost:24450', 'https://127.0.0.1:24450']) {
    const no = await ask(1, '/msg', { method: 'POST', headers: { origin, 'content-type': 'application/octet-stream' }, data: u8(1) });
    assert.deepEqual([no.status, no.headers['access-control-allow-origin']], [403, undefined], origin);
    assert.equal((await ask(1, '/msg', { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST' } })).status, 403, origin);
  }

  const type = { 'content-type': 'application/octet-stream' };
  const post = async (headers, data = u8(5)) => (await ask(1, '/msg', { method: 'POST', headers, data })).status;
  for (const simple of [{}, { 'content-type': 'text/plain' }, { 'content-type': 'application/x-www-form-urlencoded' }]) assert.equal(await post({ origin: HUB, ...simple }), 415);
  assert.equal(await post({ ...type, 'sec-fetch-site': 'cross-site' }), 403);
  assert.equal(await post({ ...type, 'content-length': (1 << 20) + 1 }), 413);
  assert.deepEqual(got, [], 'a refused request reached the node');
  const flight = await ask(1, '/msg', { method: 'OPTIONS', headers: { origin: HUB, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } });
  assert.deepEqual([flight.status, flight.headers['access-control-allow-headers'], flight.headers['access-control-max-age']], [204, 'content-type', '600']);
  assert.deepEqual([await post({ origin: HUB, ...type }), await post(type)], [200, 200]);
  assert.deepEqual(got, [[5], [5]]);

  assert.deepEqual([(await ask(1, '/json')).status, (await ask(1, '//')).status, (await ask(1, '/none')).status], [400, 400, 404]);
  const log = t.mock.method(console, 'error', () => {});
  const boom = await ask(1, '/boom');
  assert.deepEqual([boom.status, boom.text, log.mock.callCount()], [500, 'internal error', 1]);
  await assert.rejects(fetch('http://localhost:24451/genesis'), 'plain HTTP must not work');
  assert.ok(server.maxConnections > 0 && server.requestTimeout <= 15_000 && server.headersTimeout <= 10_000);
});

test('peer messages need a trusted certificate and never follow a redirect', async (t) => {
  t.after(() => tls.setDefaultCACertificates(trusted));
  const got = [];
  const target = await serve({ port: 24451, origin: HUB, genesis: u8(7), wasm: u8(0), devnet: config(), runtime: { ...quiet, receive: (m) => { got.push([...m]); return []; } } });
  t.after(() => close(target));
  let asked = 0;
  const moved = https.createServer({ cert: fs.readFileSync(cert.cert), key: fs.readFileSync(cert.key) }, (req, res) => { asked++; req.resume(); res.writeHead(307, { location: `${VALIDATORS[0]}/msg` }).end(); });
  await new Promise((ok) => moved.listen(24455, '127.0.0.1', ok));
  t.after(() => close(moved));
  const sender = new Runtime({ node: null, epochMs: 500, peers: [] });
  await sender.deliver(VALIDATORS[0], u8(1));
  assert.deepEqual([sender.failedReplies, got.length], [1, 0], 'an unknown CA must fail');
  tls.setDefaultCACertificates([...trusted, ca]);
  await sender.deliver(SPARE, u8(2));
  assert.deepEqual([sender.failedReplies, asked, got.length], [2, 1, 0], 'a redirect must fail');
  await sender.deliver(VALIDATORS[0], u8(3));
  assert.deepEqual([sender.failedReplies, got], [2, [[3]]]);
});

test('three validators finalize over HTTPS without the fourth, and report one healthy state', { timeout: 60_000 }, async (t) => {
  tls.setDefaultCACertificates([...trusted, ca]);
  t.after(() => tls.setDefaultCACertificates(trusted));
  const seeds = [0, 1, 2, 3].map((i) => ref.seedOf(`v${i}`)), epochMs = 200;
  const genesis = makeGenesis({ name: 'tls', artifact, registry: ref.h('wc/registry', engine.call(1)), epochMs, validators: seeds.map(ref.publicKey), grants: [] });
  const chain = ref.h('wc/genesis', genesis);
  const nodes = [];
  t.after(async () => {
    for (const n of nodes) n.runtime.stop();
    await Promise.all(nodes.map((n) => close(n.server)));
    for (const n of nodes) n.node.close();
  });
  for (const i of [0, 1, 2]) {
    const node = new ChainNode({ engine, genesis, dir: at(`v${i}`), me: i, seed: seeds[i] });
    const runtime = new Runtime({ node, epochMs, peers: VALIDATORS.filter((_, j) => j !== i) });
    nodes.push({ node, runtime, server: await serve({ port: 24451 + i, origin: HUB, runtime, genesis, wasm, devnet: config(VALIDATORS[i]) }) });
  }
  const health = async (i) => { const r = await ask(i + 1, '/health'); assert.equal(r.status, 200); return JSON.parse(r.text); };
  assert.deepEqual([(await health(0)).height, (await health(0)).failedReplies], [0, 0]);
  for (const n of nodes) n.runtime.start();
  const sender = new Runtime({ node: null, epochMs, peers: [] });
  await sender.deliver(VALIDATORS[0], txMessage(engine.signTx(ref.seedOf('ann'), chain, Tx.JOIN, 0, name16('ann'))));
  assert.equal(sender.failedReplies, undefined);
  const [all, final] = await until('one finalized state', async () => {
    const hs = await Promise.all([0, 1, 2].map(health));
    // The chain keeps finalizing, so read node 0 in the same attempt and retry if it has moved on.
    const { final, hash } = nodes[0].node.view();
    return hs.every((h) => h.height > 0 && h.pool === 0 && h.hash === hex(hash)) && [hs, final];
  });
  assert.equal(engine.lobby(final).players.length, 1);
  for (const h of all) {
    assert.deepEqual(Object.keys(h).sort(), ['chain', 'failedReplies', 'hash', 'height', 'pool', 'state']);
    assert.deepEqual([h.chain, h.state], [hex(chain), hex(engine.roots(final).state)]);
    assert.ok(h.failedReplies > 0, 'the lost validator must show');
  }
  // A failed node throws on its next beat, as it should, so stop the beats before asking for its health.
  nodes[2].runtime.stop();
  nodes[2].node.failed = true;
  const down = await ask(3, '/health');
  nodes[2].node.failed = false;
  assert.deepEqual([down.status, down.text], [503, 'recovery required']);
});
