// Runs a game operator on this machine: files, timers, sockets and the page. operator.mjs plays.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Engine } from '../web/world.mjs';
import { ChainNode, writeAtomic } from './node.mjs';
import { body, serve } from './http.mjs';
import { MAX_BACKLOG, MAX_STREAMS, Operator, READY_MS } from './operator.mjs';

const WEB = fileURLToPath(new URL('../web/', import.meta.url));
const FILES = { '/arcade.css': ['arcade.css', 'text/css; charset=utf-8'], '/': ['index.html', 'text/html; charset=utf-8'], ...Object.fromEntries(['world', 'checkpoint', 'runtime', 'client', 'ui', 'arcade', 'catalog', 'studio', 'wallet', 'rollback', 'pong', 'account', 'view', 'rooms', 'offline'].map((n) => [`/${n}.mjs`, [`${n}.mjs`, 'text/javascript; charset=utf-8']])) };

/** The operator's durable bytes, one file each. */
class Files {
  constructor(dir) {
    this.dir = dir;
    for (const d of ['content', 'openings', 'matches']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  }
  file(kind, id) { return path.join(this.dir, kind, id); }
  put(kind, id, bytes) { writeAtomic(this.file(kind, id), bytes); }
  get(kind, id) { return fs.existsSync(this.file(kind, id)) ? new Uint8Array(fs.readFileSync(this.file(kind, id))) : null; }
  drop(kind, id) { fs.rmSync(this.file(kind, id), { force: true }); }
  list(kind) {
    const age = (f) => fs.statSync(this.file(kind, f)).mtimeMs;
    return fs.readdirSync(path.join(this.dir, kind)).sort((a, b) => age(a) - age(b));
  }
}

/** Names the page this hub serves: its genesis and every file. */
function shellOf(genesis) {
  const shell = createHash('sha256').update(genesis);
  for (const [name] of Object.values(FILES)) shell.update(fs.readFileSync(path.join(WEB, name)));
  return shell.digest('hex');
}

export class Hub extends Operator {
  constructor({ engine, genesis, dir, ...rest }) {
    const node = new ChainNode({ engine, genesis, dir: path.join(dir, 'chain') });
    super({ engine, genesis, node, files: new Files(dir), shell: shellOf(genesis), ...rest });
    this.dir = dir;
  }

  file(kind, id) { return this.files.file(kind, id); }

  start() {
    const beat = () => { this.setUp(); this.pairUp(); this.follow(); };
    this.runtime.start();
    beat();
    this.timer = setInterval(beat, 250);
    this.keepalive = setInterval(() => {
      for (const { res } of this.streams) if (!res.destroyed && !res.writableEnded && !res.writableLength) res.write(': ping\n\n');
    }, 15000);
  }

  stop() {
    clearInterval(this.timer);
    clearInterval(this.keepalive);
    this.runtime.stop();
    for (const m of this.matches.values()) this.halt(m);
    for (const s of this.streams) s.res.end();
    this.node.close();
  }

  hold(m) { m.wait = setTimeout(() => this.play(m), READY_MS); }
  play(m) {
    clearTimeout(m.wait);
    if (m.timer || m.done) return;
    m.timer = setInterval(() => this.step(m), this.tickMs);
  }
  halt(m) { clearInterval(m.timer); clearTimeout(m.wait); }

  async route(req, res, url) {
    if (FILES[url.pathname]) {
      const [file, type] = FILES[url.pathname];
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }).end(fs.readFileSync(path.join(WEB, file)));
      return undefined;
    }
    if (url.pathname.split('/')[1] !== 'stream') return this.answer(req.method, url, () => body(req));
    if (this.streams.size >= MAX_STREAMS) return res.writeHead(503).end();
    const s = { who: Number(url.searchParams.get('who')), res, send: (event, data) => {
      // A slow reader reconnects and uses the journal and tick log to repair.
      if (res.destroyed || res.writableEnded || res.writableLength > MAX_BACKLOG) {
        this.streams.delete(s);
        return res.destroy();
      }
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } };
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' }).write(': open\n\n');
    res.once('close', () => this.streams.delete(s));
    this.listen(s);
    return undefined;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const c = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const genesis = new Uint8Array(fs.readFileSync(c.genesis));
  const wasm = new Uint8Array(fs.readFileSync(c.wasm));
  const engine = await Engine.load(wasm, genesis);
  const hub = new Hub({ engine, genesis, dir: c.dir, peers: c.peers, tickMs: c.tickMs, seed: new Uint8Array(fs.readFileSync(c.seed)), map: new Uint8Array(fs.readFileSync(c.map)) });
  await serve({ port: c.port, runtime: hub.runtime, genesis, wasm, routes: (...a) => hub.route(...a) });
  hub.start();
  console.log(`hub listening on ${c.port}`);
}
