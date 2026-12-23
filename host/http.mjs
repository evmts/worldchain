// A small HTTP server for a chain node. Listens on loopback only.
import http from 'node:http';
import { MAX_CHECKPOINT, Refused, frames } from '../web/world.mjs';

const CORS = { 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET, POST, PUT' };
const LIMIT = 1 << 20;

export async function body(req) {
  const parts = [];
  let n = 0;
  for await (const p of req) {
    if ((n += p.length) > LIMIT) throw Object.assign(new Error('too large'), { status: 413 });
    parts.push(p);
  }
  return new Uint8Array(Buffer.concat(parts));
}

/**
 * Serves `POST /msg`, `GET /checkpoint`, `GET /genesis` and `GET /world.wasm`, then `routes`.
 * A route returns bytes, a plain object for JSON, or undefined if it answered by itself.
 */
export function serve({ port, origin = `http://127.0.0.1:${port}`, runtime, genesis, wasm, routes = async () => null }) {
  // Browsers offer passkeys at `localhost` but not at an IP address. Both names mean this machine.
  const origins = [origin, origin.replace('//127.0.0.1:', '//localhost:')];
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  const server = http.createServer(async (req, res) => {
    if (!hosts.includes(req.headers.host) || (req.headers.origin && !origins.includes(req.headers.origin))) {
      return res.writeHead(403).end();
    }
    res.setHeader('access-control-allow-origin', req.headers.origin ?? origin);
    res.setHeader('vary', 'Origin');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('content-security-policy', "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' http://localhost:* http://127.0.0.1:*; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const send = (status, type, data) => res.writeHead(status, { ...CORS, 'content-type': type, 'cache-control': 'no-store' }).end(data);
    try {
      if (req.method === 'OPTIONS') return send(204, 'text/plain');
      const url = new URL(req.url, 'http://localhost');
      let out;
      if (req.method === 'POST' && url.pathname === '/msg') out = frames(runtime.receive(await body(req)));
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
      console.error(e);
      send(500, 'text/plain', 'internal error');
    }
  });
  return new Promise((ok, no) => server.once('error', no).listen(port, '127.0.0.1', () => ok(server)));
}
