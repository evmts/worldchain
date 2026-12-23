// The game operator inside a Durable Object. Rows replace files, and the object's alarm replaces
// timers: the coordinator calls `pulse` while `active` is true. See ../docs/devnet.md.
import { MAX_BACKLOG, MAX_CONTENT, MAX_STREAMS, Operator, READY_MS } from '../host/operator.mjs';
import { Refused } from '../web/world.mjs';

const BEAT_MS = 250, PING_MS = 15_000, IDLE_MS = 30_000;
const HEADS = ['info', 'stream', 'content', 'opening', 'ticks', 'queue', 'leave', 'sign', 'ready', 'act'];
const text = new TextEncoder();

/** The operator's files as SQLite rows. Replacing a row keeps its rowid, so rowid is age. */
class Rows {
  constructor(sql) {
    this.sql = sql;
    sql.exec('CREATE TABLE IF NOT EXISTS operator_files (kind TEXT NOT NULL, id TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY (kind, id))');
  }
  put(kind, id, data) { this.sql.exec('INSERT INTO operator_files (kind, id, data) VALUES (?, ?, ?) ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data', kind, id, data); }
  get(kind, id) {
    const [row] = this.sql.exec('SELECT data FROM operator_files WHERE kind = ? AND id = ?', kind, id).toArray();
    return row ? new Uint8Array(row.data) : null;
  }
  drop(kind, id) { this.sql.exec('DELETE FROM operator_files WHERE kind = ? AND id = ?', kind, id); }
  list(kind) { return this.sql.exec('SELECT id FROM operator_files WHERE kind = ? ORDER BY rowid', kind).toArray().map((r) => r.id); }
}

class CloudOperator extends Operator {
  constructor({ storage, ...o }) {
    super({ ...o, files: new Rows(storage.sql) });
    Object.assign(this, { storage, sent: Promise.resolve(), seen: new Map(), beatAt: 0, pingAt: 0 });
    this.runtime.deliver = () => { throw new Error('assign operator.runtime.deliver first'); };
    this.touch();
    this.recognize(); // A restarted hub answers /info at once.
  }

  // An absent time compares false, so a match that is neither held nor playing does nothing.
  hold(m) { m.playAt = this.now() + READY_MS; }
  play(m) {
    m.playAt = undefined;
    if (!m.done) m.tickAt ??= this.now() + this.tickMs;
  }
  halt(m) { m.playAt = m.tickAt = undefined; }

  /**
   * Sends an event only after every write before it is durable. A player must never hold a tick
   * that a restarted object could sign differently. If a write fails, nothing more is sent.
   */
  emit(event, data, only) {
    this.sent = Promise.all([this.sent, this.storage.sync()]).then(() => super.emit(event, data, only));
    this.sent.catch(() => {}); // `pulse` and `route` report it.
  }

  busy() { return this.waiting.length > 0 || this.offers.size > 0 || this.matches.size > 0; }
  touch(now = this.now()) { this.idleAt = now + IDLE_MS; }
  active(now = this.now()) { return !this.ready || this.busy() || now < this.idleAt; }

  /** Does everything that is due. Resolves when its events are on their streams. */
  async pulse(now = this.now()) {
    for (const m of [...this.matches.values()]) {
      if (now >= m.playAt) this.play(m);
      if (!(now >= m.tickAt)) continue;
      // Keep the pace through a few late alarms. After a longer gap start again, never burst.
      m.tickAt = now - m.tickAt < this.tickMs ? m.tickAt + this.tickMs : now + this.tickMs;
      this.step(m);
    }
    if (now - this.beatAt >= BEAT_MS) {
      this.beatAt = now;
      this.expire(now);
      this.pairUp(now);
      this.follow();
      // A full pool can refuse the bond or the map. The next beat tries again.
      try { this.setUp(); } catch (e) { if (!(e instanceof Refused)) throw e; }
    }
    if (now - this.pingAt >= PING_MS) {
      this.pingAt = now;
      for (const s of this.streams) s.write(': ping\n\n');
    }
    if (this.busy()) this.touch(now);
    await this.sent;
  }

  /** Drops queued players whose page has gone, so that they cannot keep the alarm running. */
  expire(now) {
    const here = new Set([...this.streams].map((s) => s.who));
    this.seen = new Map(this.waiting.map((e) => [e, here.has(e) ? now : this.seen.get(e) ?? now]));
    this.waiting = this.waiting.filter((e) => now - this.seen.get(e) < IDLE_MS || !this.choices.delete(e));
  }
}

/** @param {object} o See ../docs/devnet.md. `storage` is `ctx.storage` of a SQLite-backed object. */
export const makeOperator = (o) => new CloudOperator(o);

const reply = (status, type, body) => new Response(body, { status, headers: { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });

/** Reads a request body, but no more of it than the largest content. */
async function read(request) {
  const parts = [];
  let n = 0;
  for await (const p of request.body ?? []) {
    if ((n += p.length) > MAX_CONTENT) throw Object.assign(new Error('too large'), { status: 413 });
    parts.push(p);
  }
  const out = new Uint8Array(n);
  n = 0;
  for (const p of parts) { out.set(p, n); n += p.length; }
  return out;
}

function stream(operator, who) {
  if (operator.streams.size >= MAX_STREAMS) return reply(503, 'text/plain', 'too many streams');
  let s;
  const body = new ReadableStream({
    start(out) {
      s = {
        who,
        write(chunk) {
          // A slow reader reconnects and uses the journal and tick log to repair.
          if (out.desiredSize > 0) return out.enqueue(text.encode(chunk));
          operator.streams.delete(s);
          out.error(new Error('slow reader'));
        },
        send(event, data) { s.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); },
      };
      s.write(': open\n\n');
    },
    cancel() { operator.streams.delete(s); },
  }, new ByteLengthQueuingStrategy({ highWaterMark: MAX_BACKLOG }));
  operator.listen(s);
  operator.touch();
  return reply(200, 'text/event-stream', body);
}

/** Answers a hub request, or returns null if the path is not the hub's. */
export async function route(operator, request) {
  const url = new URL(request.url), head = url.pathname.split('/')[1];
  if (!HEADS.includes(head)) return null;
  try {
    if (head === 'stream') return stream(operator, Number(url.searchParams.get('who')));
    if (request.method !== 'GET') operator.touch();
    const out = await operator.answer(request.method, url, () => read(request));
    if (out === null) return reply(404, 'text/plain', 'not found');
    await operator.storage.sync(); // The answer may hold a tick that was signed a moment ago.
    return out instanceof Uint8Array ? reply(200, 'application/octet-stream', out) : reply(200, 'application/json', JSON.stringify(out));
  } catch (e) {
    if (e instanceof Refused) return reply(422, 'text/plain', e.why);
    if (e instanceof SyntaxError) return reply(400, 'text/plain', 'bad JSON');
    if (e.status) return reply(e.status, 'text/plain', e.message);
    console.error(e);
    return reply(500, 'text/plain', 'internal error');
  }
}
