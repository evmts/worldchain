// A small HTTP server for a chain node. Listens on loopback only, unless `devnet` names
// a bind address, a certificate and every origin of the network.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { X509Certificate } from 'node:crypto';
import { MAX_CHECKPOINT, Refused, frames, hex } from '../web/world.mjs';

const CORS = { 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET, POST, PUT' };
const LIMIT = 1 << 20;
/** A stalled handshake, header or body must not hold a socket. Streams are responses, so they may stay open. */
const BOUNDS = { handshakeTimeout: 10_000, headersTimeout: 10_000, requestTimeout: 15_000, connectionsCheckingInterval: 5_000 };
const MAX_SOCKETS = 1024;
const policy = (connect) => `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' ${connect}; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;

export async function body(req) {
  const parts = [];
  let n = 0;
  for await (const p of req) {
    if ((n += p.length) > LIMIT) throw Object.assign(new Error('too large'), { status: 413 });
    parts.push(p);
  }
  return new Uint8Array(Buffer.concat(parts));
}

/** Browsers offer passkeys at `localhost` but not at an IP address. Both names mean this machine. */
function loopback(port, hub) {
  return {
    host: '127.0.0.1',
    hosts: [`127.0.0.1:${port}`, `localhost:${port}`],
    origins: [hub, hub.replace('//127.0.0.1:', '//localhost:')],
    csp: policy('http://localhost:* http://127.0.0.1:*'),
  };
}

// The names end up in a header, so take only plain hosts: a URL host may hold `;`.
const ORIGIN = /^https:\/\/([a-z0-9.-]+|\[[0-9a-f:.]+\])(:\d+)?$/;
export function secure(name, value) {
  if (typeof value !== 'string' || !ORIGIN.test(value) || URL.parse(value)?.origin !== value) {
    throw new Error(`devnet: ${name} must be a canonical HTTPS origin, like https://hub.example:7443`);
  }
  return value;
}

/** Checks a devnet config whole. Anything missing stops the process; nothing falls back to HTTP. */
function distributed(devnet, hub, peers) {
  const { host = '127.0.0.1', origin, validators, tls } = devnet ?? {};
  if (!net.isIP(host) || ['0.0.0.0', '::'].includes(host)) throw new Error('devnet: host must be one explicit IP address');
  secure('hub origin', hub);
  secure('origin', origin);
  if (!Array.isArray(validators) || validators.length !== 4) throw new Error('devnet: validators must list four origins');
  validators.forEach((v, i) => secure(`validators[${i}]`, v));
  const all = [hub, ...validators];
  if (new Set(all).size !== all.length) throw new Error('devnet: the hub and validators need five different origins');
  if (!all.includes(origin)) throw new Error('devnet: origin is neither the hub nor a validator');
  if (!peers.every((p) => p !== origin && validators.includes(p))) throw new Error('devnet: every peer must be another listed validator');
  for (const k of ['cert', 'key']) {
    if (typeof tls?.[k] !== 'string' || !path.isAbsolute(tls[k])) throw new Error(`devnet: tls.${k} must be an absolute file path`);
  }
  const cert = fs.readFileSync(tls.cert), key = fs.readFileSync(tls.key);
  const url = new URL(origin), name = url.hostname.replace(/^\[|\]$/g, ''), leaf = new X509Certificate(cert);
  if (!(net.isIP(name) ? leaf.checkIP(name) : leaf.checkHost(name))) throw new Error('devnet: the certificate does not name this origin');
  return { host, hosts: [url.host], origins: [hub], csp: policy(all.join(' ')), tls: { cert, key } };
}

/**
 * Why a devnet refuses a request before reading it, or undefined. A page elsewhere can send a
 * "simple" POST without asking first. Browsers label those with Origin or Sec-Fetch-Site, and
 * `/msg` also takes only a type that needs a preflight, which other origins fail.
 */
function refusal({ method, headers }, url) {
  if (!url) return [400, 'bad request'];
  if (Number(headers['content-length']) > LIMIT) return [413, 'too large'];
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return;
  if (!headers.origin && !['same-origin', undefined].includes(headers['sec-fetch-site'])) return [403, 'cross-origin write'];
  if (url.pathname === '/msg' && headers['content-type'] !== 'application/octet-stream') return [415, 'use application/octet-stream'];
}

/**
 * Serves `POST /msg`, `GET /health`, `GET /checkpoint`, `GET /genesis` and `GET /world.wasm`, then `routes`.
 * A route returns bytes, a plain object for JSON, or undefined if it answered by itself.
 * @param {object} o
 * @param {string} [o.origin] The hub's origin, the only one whose pages may call this server.
 * @param {{host?: string, origin: string, validators: string[], tls: {cert: string, key: string}}} [o.devnet]
 *   Serves HTTPS at this machine's own `origin`. `cert` and `key` are absolute file paths.
 */
export async function serve({ port, origin = `http://127.0.0.1:${port}`, runtime, genesis, wasm, routes = async () => null, devnet }) {
  const { host, hosts, origins, csp, tls } = devnet === undefined ? loopback(port, origin) : distributed(devnet, origin, runtime.peers);
  // Hashing the state costs more than asking for it, so do it once per state.
  let seen, report;
  const health = () => {
    const { node } = runtime;
    if (node.state !== seen) {
      const v = node.view();
      report = { height: v.height, hash: hex(v.hash), state: hex(node.engine.roots(v.final).state), chain: hex(v.chain), pool: v.pool };
      seen = node.state;
    }
    return { ...report, failedReplies: runtime.failedReplies ?? 0 };
  };
  const answer = async (req, res) => {
    if (!hosts.includes(req.headers.host) || (req.headers.origin && !origins.includes(req.headers.origin))) {
      return res.writeHead(403).end();
    }
    res.setHeader('access-control-allow-origin', req.headers.origin ?? origin);
    res.setHeader('vary', 'Origin');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('content-security-policy', csp);
    const send = (status, type, data) => res.writeHead(status, { ...CORS, 'content-type': type, 'cache-control': 'no-store' }).end(data);
    try {
      if (tls) {
        const no = refusal(req, URL.parse(req.url, origin));
        if (no) {
          res.setHeader('connection', 'close'); // The body stays unread.
          return send(no[0], 'text/plain', no[1]);
        }
        res.setHeader('access-control-max-age', '600');
      }
      if (req.method === 'OPTIONS') return send(204, 'text/plain');
      const url = new URL(req.url, 'http://localhost');
      let out;
      if (req.method === 'POST' && url.pathname === '/msg') out = frames(runtime.receive(await body(req)));
      else if (req.method === 'GET' && url.pathname === '/health') {
        if (runtime.node.failed) return send(503, 'text/plain', 'recovery required');
        out = health();
      }
      else if (req.method === 'GET' && url.pathname === '/checkpoint') {
        const node = runtime.node;
        if (node.failed) return send(503, 'text/plain', 'recovery required');
        const { height, final } = node.view();
        // Each journal append batch ends at a direct FINALIZE certificate.
        const cert = node.journal?.certs[height - 1];
        if (!height || !cert) return send(404, 'text/plain', 'no checkpoint');
        if (cert.length + final.length + 8 > MAX_CHECKPOINT) return send(413, 'text/plain', 'checkpoint too large');
        out = frames([cert, final]);
      }
      else if (url.pathname === '/genesis') out = genesis;
      else if (url.pathname === '/world.wasm') return send(200, 'application/wasm', wasm);
      else out = await routes(req, res, url);
      if (out === undefined) return;
      if (out === null) return send(404, 'text/plain', 'not found');
      if (out instanceof Uint8Array) return send(200, 'application/octet-stream', out);
      send(200, 'application/json', JSON.stringify(out));
    } catch (e) {
      if (e instanceof Refused) return send(422, 'text/plain', e.why);
      if (e.status) return send(e.status, 'text/plain', e.message);
      if (tls && e instanceof SyntaxError) return send(400, 'text/plain', 'bad request');
      console.error(e);
      send(500, 'text/plain', 'internal error');
    }
  };
  const server = tls ? https.createServer({ ...tls, ...BOUNDS }, answer) : http.createServer(answer);
  if (tls) server.maxConnections = MAX_SOCKETS;
  return new Promise((ok, no) => server.once('error', no).listen(port, host, () => ok(server)));
}
