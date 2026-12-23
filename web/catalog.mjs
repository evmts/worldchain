// Platform bindings for world.arcade. The signed content row in the local
// observer is the catalog. A response from the file host is never a receipt.
import { Reader, Tx, blob, hex, same, u8, u32, list, unframes } from './world.mjs';

export class Arcade {
  state = new Uint8Array(6);
  constructor(engine) { this.engine = engine; }
  dispatch(action, game = 0) {
    this.state = this.engine.call(100, this.state, u8(action), u32(game));
    return this.page;
  }
  get page() { return this.state[0]; }
  get game() { return new Reader(this.state.slice(1)).u32(); }
  get flags() { return this.state[5]; }
}

export function published(c, publisher, digest) {
  return new Reader(c.engine.call(101, blob(c.raw.final), u32(publisher), digest)).u32();
}

export async function deploy(c, bytes) {
  const publisher = c.me?.entity;
  if (!publisher) throw Error('Join the lobby before deploying.');
  const immutable = bytes.slice();
  const body = c.engine.call(102, blob(immutable));
  const digest = c.engine.contentDigest(immutable);
  const res = await fetch(c.hub + '/content', {method:'PUT', body:immutable, signal: AbortSignal.timeout(5000)});
  if (!res.ok || (await res.json()).id !== hex(digest)) throw Error('The hub did not store this build.');
  const check = await fetch(c.hub + '/content/' + hex(digest), {signal:AbortSignal.timeout(5000)});
  if (!check.ok || !same(immutable, new Uint8Array(await check.arrayBuffer()))) throw Error('The uploaded game did not verify.');
  if (!published(c, publisher, digest)) {
    try { await c.send(Tx.PUBLISH, body); }
    catch(e) {
      if (!c.signer?.approve || e.why !== 'Forbidden') throw e;
      const { txs } = await c.signer.approve({world:c.raw.predicted,steps:[{kind:Tx.PUBLISH,body}]});
      for(const tx of txs)c.submit(tx);
    }
  }
  return { publisher, digest };
}

export function playback(engine, start, ticks) {
  const session = engine.call(104, blob(start), list(ticks.map(blob)));
  return engine.sessionView(session);
}

// The hub supplies an opening and a public log. Reconstruct the starting
// session against a verified lease and reject any invalid tick before drawing.
export async function watch(c, lease) {
  const id = hex(lease.id);
  const opening = await fetch(c.hub + '/opening/' + id, {signal:AbortSignal.timeout(3000)});
  if (!opening.ok) throw Error('This table is no longer available.');
  const bytes = new Uint8Array(await opening.arrayBuffer());
  if (!same(c.engine.openId(bytes), lease.id)) throw Error('Wrong opening.');
  const row = c.final.maps.find(m => m.entity === lease.map)?.row;
  const map = row && await c.content(row);
  if (!map) throw Error('Game unavailable.');
  const start = c.engine.sessionNew(c.raw.final, lease.entity, bytes, map);
  const ticks = [];
  let session = start;
  return {
    start, ticks,
    async read() {
      const res = await fetch(c.hub + '/ticks/' + id + '?from=' + ticks.length, {signal:AbortSignal.timeout(3000)});
      if (!res.ok) throw Error('Cannot fetch ticks.');
      for (const t of unframes(new Uint8Array(await res.arrayBuffer()))) {
        session = c.engine.sessionCommit(session, t);
        ticks.push(t);
      }
      return c.engine.sessionView(session);
    },
  };
}
