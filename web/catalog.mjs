// Platform bindings for world.arcade. The signed content row in the local
// observer is the catalog. A response from the file host is never a receipt.
import { Reader, Tx, blob, hex, same, u8, u32, list, unframes } from './world.mjs';

const HEX64 = /^[0-9a-f]{64}$/;
const POS_INT = /^[1-9]\d*$/;
const hex32 = (value, label) => {
  const s = value instanceof Uint8Array && value.length === 32 ? hex(value) : value;
  if (typeof s !== 'string' || !HEX64.test(s)) throw RangeError(`Invalid ${label}`);
  return s;
};
const trustedOrigin = (origin) => {
  const url = new URL(origin);
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !local) || url.username || url.password) {
    throw RangeError('Invalid origin');
  }
  return url.origin;
};

/** Canonical share link pinning chain, map ID, and content digest. Never triggers signing. */
export function shareUrl({ origin, chain, map, digest, sync = false }) {
  const base = trustedOrigin(origin);
  const chainHex = hex32(chain, 'chain');
  if (!Number.isInteger(map) || map < 1 || map > 0xffffffff) throw RangeError('Invalid map');
  const digestHex = hex32(digest, 'digest');
  const params = new URLSearchParams({ chain: chainHex, map: String(map), digest: digestHex });
  if (sync) params.set('sync', 'checkpoint');
  return `${base}/#${params}`;
}

/** Parses a `#chain=...&map=...&digest=...` fragment, or returns null when absent. */
export function parseShare(hash) {
  const params = hash instanceof URLSearchParams
    ? hash
    : new URLSearchParams(String(hash ?? '').replace(/^#/, ''));
  if (!params.has('map') && !params.has('digest')) return null;
  if (params.has('auto') || params.has('game') ||
      ['chain','map','digest','sync'].some(k => params.getAll(k).length > 1)) throw Error('Invalid game link.');
  const chain = params.get('chain') ?? '';
  const rawMap = params.get('map') ?? '';
  const digest = params.get('digest') ?? '';
  if (!HEX64.test(chain) || !POS_INT.test(rawMap) || !HEX64.test(digest)) {
    throw Error('Invalid game link.');
  }
  const map = Number(rawMap);
  if (!Number.isSafeInteger(map) || map < 1 || map > 0xffffffff) {
    throw Error('Invalid game link.');
  }
  return { chain, map, digest, sync: params.get('sync') === 'checkpoint' };
}

/** Verifies a parsed share target against finalized chain state and optional game bytes. */
export function verifySharedMap(engine, lobby, share, bytes) {
  const entry = lobby?.maps?.find((m) => m.entity === share.map);
  if (!entry) return { status: 'pending' };
  const rowDigest = hex(entry.row.slice(8));
  if (rowDigest !== share.digest) throw Error('Shared game digest does not match chain.');
  if (!bytes) return { status: 'matched', entity: entry.entity, row: entry.row, digest: rowDigest };
  engine.checkContent(entry.row, bytes);
  if (hex(engine.contentDigest(bytes)) !== share.digest) {
    throw Error('Shared game digest does not match content.');
  }
  return { status: 'verified', entity: entry.entity, row: entry.row, digest: rowDigest };
}

/** Copies text via Clipboard API, falling back to selection copy, or 'manual' when unavailable. */
export async function copyText(text, { clipboard = globalThis.navigator?.clipboard, doc = globalThis.document } = {}) {
  if (typeof clipboard?.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return 'copied';
    } catch { /* Fall through to selection copy or manual input fallback. */ }
  }
  if (doc?.body && typeof doc.createElement === 'function' && typeof doc.execCommand === 'function') {
    const area = doc.createElement('textarea');
    area.value = text;
    area.readOnly = true;
    area.setAttribute?.('readonly', '');
    if (area.style) {
      area.style.position = 'fixed';
      area.style.top = '0';
      area.style.left = '0';
      area.style.opacity = '0';
      area.style.fontSize = '16px';
    }
    doc.body.append(area);
    try {
      area.focus?.({ preventScroll: true });
      area.select?.();
      area.setSelectionRange?.(0, text.length);
      if (doc.execCommand('copy')) return 'copied';
    } catch { /* Fall through to manual fallback. */ }
    finally { area.remove?.(); }
  }
  return 'manual';
}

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
