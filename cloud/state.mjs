// Synchronous Durable Object SQLite. Persist both sides of a finalization in
// one transaction before releasing any messages. Read old blocks on demand.
import { OBSERVER, NO_SEED, Vote, hex, parseCertified, same } from '../web/world.mjs';

const CHUNK = 512 * 1024;
export class StoredNode {
  constructor({ storage, engine, genesis, me = OBSERVER, seed = NO_SEED }) {
    Object.assign(this, {storage, engine, me, seed});
    this.sql = storage.sql;
    const fresh = engine.nodeNew(genesis, me);
    const chain = hex(engine.nodeView(fresh).chain);
    const rows = this.sql;
    storage.transactionSync(() => {
      rows.exec('CREATE TABLE IF NOT EXISTS identity(chain TEXT NOT NULL, role INTEGER NOT NULL)');
      rows.exec('CREATE TABLE IF NOT EXISTS snapshot(part INTEGER PRIMARY KEY, data BLOB NOT NULL)');
      rows.exec('CREATE TABLE IF NOT EXISTS history(height INTEGER PRIMARY KEY, cert BLOB NOT NULL)');
      const [bound] = rows.exec('SELECT * FROM identity');
      if (!bound) {
        rows.exec('INSERT INTO identity VALUES (?,?)',chain,me);
        this.persist(fresh);
      } else if (bound.chain !== chain || bound.role !== me) throw Error('Wrong origin or voting identity');
    });
    const parts = [...rows.exec('SELECT data FROM snapshot ORDER BY part')];
    if (!parts.length) throw Error('Missing vote record');
    const state = new Uint8Array(parts.reduce((n, p) => n + p.data.byteLength,0));
    let at=0;
    for (const {data} of parts) { state.set(new Uint8Array(data),at); at+=data.byteLength; }
    this.state = state;
    const v = this.view();
    const [last] = rows.exec('SELECT height, cert FROM history ORDER BY height DESC LIMIT 1');
    if (hex(v.chain)!==chain || (last?.height ?? 0)!==v.height ||
        (last && !same(parseCertified(new Uint8Array(last.cert)).state,engine.roots(v.final).state))) {
      throw Error('Stored checkpoint and journal disagree');
    }
  }

  view() { return this.engine.nodeView(this.state); }

  persist(state) {
    this.sql.exec('DELETE FROM snapshot');
    for (let i=0;i<state.length;i+=CHUNK) {
      this.sql.exec('INSERT INTO snapshot VALUES (?,?)', i/CHUNK, state.slice(i,i+CHUNK).buffer);
    }
  }

  head(height) {
    const [row] = this.sql.exec('SELECT cert FROM history WHERE height=?',height);
    return row && new Uint8Array(row.cert);
  }

  replay(from,to) {
    const result = [];
    let bytes=0;
    for (const row of this.sql.exec('SELECT cert FROM history WHERE height>? AND height<=? ORDER BY height',from,to)) {
      const cert = new Uint8Array(row.cert);
      result.push(cert);
      bytes += cert.length+4;
      if ((result.length >= 256 || bytes >= 245760) && parseCertified(cert).kind === Vote.FINALIZE) break;
    }
    return result;
  }

  handle(now,msg) {
    const {node,actions} = this.engine.nodeStep(this.state, now, msg, this.seed);
    const final = actions.filter(a => a.kind === 'final');
    if (final.length || actions.some(a=>a.kind==='persist')) {
      this.storage.transactionSync(() => {
        this.persist(node);
        for (const a of final) this.sql.exec('INSERT INTO history VALUES (?,?)', a.height, a.cert.slice().buffer);
      });
    }
    this.state = node;
    const reply = [];
    for (const a of actions) {
      if (a.kind === 'reply') reply.push(a.bytes);
      if (a.kind === 'replay') reply.push(...this.replay(a.from,a.to));
    }
    return {broadcast:actions.filter(a=>a.kind==='broadcast').map(a=>a.bytes), reply,
      finals:final.map(a=>a.cert), finalized:final.at(-1)?.height ?? 0};
  }
}
