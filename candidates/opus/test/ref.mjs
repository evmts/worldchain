// An independent model of the consensus-critical bytes, written against the spec in README.md
// with node:crypto. It shares no code with the Blood implementation; tests compare the two.
import * as crypto from 'node:crypto';
import { cat, u8, u32, blob, Reader } from '../web/world.mjs';

export const h = (domain, ...parts) => new Uint8Array(crypto.createHash('sha256').update(domain).update('\0').update(cat(...parts)).digest());

const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const priv = (seed) => crypto.createPrivateKey({ key: Buffer.concat([PKCS8, seed]), format: 'der', type: 'pkcs8' });
export const publicKey = (seed) => new Uint8Array(crypto.createPublicKey(priv(seed)).export({ format: 'der', type: 'spki' }).subarray(-32));
export const sign = (seed, msg) => new Uint8Array(crypto.sign(null, msg, priv(seed)));
export const verify = (key, msg, sig) => crypto.verify(null, msg, crypto.createPublicKey({ key: Buffer.concat([SPKI, key]), format: 'der', type: 'spki' }), sig);

export const seedOf = (name) => h('test', new TextEncoder().encode(name));

/** Recomputes the seven roots and the state root from an encoded world and the registry. */
export function roots(engine, world, realm = 'chain') {
  const reg = new Reader(engine.call(1));
  const mark = () => reg.at;
  const t0 = mark(); const types = reg.many((r) => ({ id: r.u16(), name: r.blob(), kind: r.u8(), placement: r.u8(), size: r.u32() }));
  const t1 = mark(); const sys = (r) => { r.u16(); r.blob(); r.u8(); r.many((r) => r.u16()); };
  reg.many(sys); const t2 = mark(); reg.many(sys); const t3 = mark();
  const r = new Reader(world);
  r.u32(); r.many((r) => r.u32());
  const entities = h('wc/entities', world.slice(0, r.at));
  const byKind = [[], [], [], []];
  for (const t of types.filter((t) => (realm === 'chain' ? t.placement < 2 : t.placement === 2))) {
    const from = r.at;
    r.u16();
    r.many((r) => { r.u32(); r.take(t.size); });
    byKind[t.kind].push(h('wc/table', world.slice(from, r.at)));
  }
  const out = {
    entities, components: h('wc/components', ...byKind[0]), resources: h('wc/resources', ...byKind[1]), content: h('wc/content', ...byKind[2]), leases: h('wc/leases', ...byKind[3]),
    systems: h('wc/systems', realm === 'chain' ? reg.b.slice(t1, t2) : reg.b.slice(t2, t3)), placement: h('wc/placement', reg.b.slice(t0, t1)),
  };
  out.state = h('wc/state', ...Object.values(out));
  return out;
}

export const blockHash = (block) => h('wc/block', block.header, h('wc/txs', block.bytes.slice(block.header.length)));
export const voteDigest = (chain, epoch, hash) => h('wc/vote', chain, u32(epoch), hash);
export const inputDigest = (id, base, head, action) => h('wc/input', id, u32(base), head, u8(action));
export const tickDigest = (id, n, head, a, b, root) => h('wc/tick', id, u32(n), head, u8(a), u8(b), root);

/** Gem Rush, written again as plain objects instead of ECS rows. */
export class Game {
  constructor(id, map) {
    this.id = id; this.tiles = map.slice(4); this.tick = 0; this.gems = [];
    this.pawns = [2, 3].map((t) => ({ at: this.tiles.indexOf(t), held: 0 }));
    this.tiles.forEach((t, i) => { if (t === 4) this.gems.push(i); });
    this.quota = this.gems.length;
  }
  step(...actions) {
    const want = this.pawns.map(({ at }, i) => {
      const x = at % 8, y = at >> 3;
      const to = { 0: at, 1: y > 0 ? at - 8 : at, 2: y < 7 ? at + 8 : at, 3: x > 0 ? at - 1 : at, 4: x < 7 ? at + 1 : at }[actions[i]];
      return this.tiles[to] === 1 ? at : to;
    });
    const [p, q] = this.pawns;
    if (want[0] !== want[1] && !(want[0] === q.at && want[1] === p.at)) { p.at = want[0]; q.at = want[1]; }
    for (const pawn of this.pawns) {
      const i = this.gems.indexOf(pawn.at);
      if (i >= 0) { this.gems.splice(i, 1); pawn.held++; }
    }
    const missing = this.quota - this.gems.length;
    for (let k = 0; k < missing; k++) {
      let c = h('wc/respawn', this.id, u32(this.tick), u32(k))[0] % 64;
      while (this.tiles[c] === 1 || this.gems.includes(c) || p.at === c || q.at === c) c = (c + 1) % 64;
      this.gems.push(c);
    }
    this.tick++;
  }
  view() {
    const xy = (i) => ({ x: i % 8, y: i >> 3 });
    return { tick: this.tick, pawns: this.pawns.map((p) => ({ ...xy(p.at), gems: p.held })), gems: this.gems.map(xy) };
  }
}

export const MAP = (() => {
  const m = new Uint8Array(68);
  m.set(new TextEncoder().encode('GEM1'));
  m[4] = 2; m[4 + 63] = 3; m[4 + 8] = 1;
  for (const i of [2, 27, 36]) m[4 + i] = 4;
  return m;
})();

/** Encodes an opening and a fresh session by hand, so tests can start without a chain. */
export const opening = ({ chain, hub = 1, seats = [2, 3], games = [0, 0], map = 4, mapBytes = MAP, validUntil = 9 }) =>
  cat(chain, u32(hub), ...seats.map(u32), ...games.map(u32), u32(map), h('wc/bytes', mapBytes), u32(validUntil));
/** No seat signatures (two empty lists), a zero hub signature and two empty queues. */
const NO_SIGS = new Uint8Array(4 + 4 + 64 + 4 + 4);
export const freshSession = (open, lease, keys, map = MAP, log = new Uint8Array()) =>
  cat(open, u32(lease), ...keys, blob(map), blob(log), NO_SIGS);

export function rng(seed) {
  let x = seed * 2654435761 >>> 0 || 1;
  return (n) => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x % n; };
}
