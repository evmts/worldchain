// An independent model of the consensus-critical bytes, written against the spec in docs/design.md
// with node:crypto. It shares no code with the Blood implementation; tests compare the two.
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { cat, u8, u32, blob, list, Reader } from '../web/world.mjs';

export const h = (domain, ...parts) => new Uint8Array(crypto.createHash('sha256').update(domain).update('\0').update(cat(...parts)).digest());

const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const priv = (seed) => crypto.createPrivateKey({ key: Buffer.concat([PKCS8, seed]), format: 'der', type: 'pkcs8' });
export const publicKey = (seed) => new Uint8Array(crypto.createPublicKey(priv(seed)).export({ format: 'der', type: 'spki' }).subarray(-32));
export const sign = (seed, msg) => new Uint8Array(crypto.sign(null, msg, priv(seed)));
export const verify = (key, msg, sig) => crypto.verify(null, msg, crypto.createPublicKey({ key: Buffer.concat([SPKI, key]), format: 'der', type: 'spki' }), sig);

export const seedOf = (name) => h('test', new TextEncoder().encode(name));

const u16 = (n) => Uint8Array.of(n & 255, n >> 8);
const text = new TextEncoder();

// Hard-coded schema independent of `world.wasm`'s self-reported registry (Astra-style).
const KIND = { component: 0, resource: 1, content: 2, lease: 3 };
const PLACEMENT = { shared: 0, committed: 1, channel: 2, local: 3 };

const EXPECTED_TYPES = [
  { id: 1, name: 'clock', kind: 'resource', placement: 'shared', size: 4 },
  { id: 2, name: 'supply', kind: 'resource', placement: 'shared', size: 4 },
  { id: 10, name: 'identity', kind: 'component', placement: 'shared', size: 48 },
  { id: 11, name: 'nonce', kind: 'component', placement: 'shared', size: 4 },
  { id: 12, name: 'position', kind: 'component', placement: 'shared', size: 8 },
  { id: 13, name: 'score', kind: 'component', placement: 'shared', size: 12 },
  { id: 14, name: 'wallet', kind: 'component', placement: 'shared', size: 4 },
  { id: 15, name: 'seat', kind: 'component', placement: 'shared', size: 36 },
  { id: 16, name: 'bond', kind: 'component', placement: 'shared', size: 4 },
  { id: 17, name: 'record', kind: 'component', placement: 'shared', size: 12 },
  { id: 18, name: 'access', kind: 'component', placement: 'shared', size: 60 },
  { id: 20, name: 'map', kind: 'content', placement: 'committed', size: 40 },
  { id: 21, name: 'avatar', kind: 'content', placement: 'committed', size: 40 },
  { id: 30, name: 'lease', kind: 'lease', placement: 'shared', size: 56 },
  { id: 31, name: 'room', kind: 'lease', placement: 'shared', size: 448 },
  { id: 40, name: 'tick', kind: 'resource', placement: 'channel', size: 4 },
  { id: 41, name: 'quota', kind: 'resource', placement: 'channel', size: 4 },
  { id: 42, name: 'seed', kind: 'resource', placement: 'channel', size: 32 },
  { id: 43, name: 'tiles', kind: 'resource', placement: 'channel', size: 64 },
  { id: 44, name: 'pawn', kind: 'component', placement: 'channel', size: 12 },
  { id: 45, name: 'purse', kind: 'component', placement: 'channel', size: 4 },
  { id: 46, name: 'gem', kind: 'component', placement: 'channel', size: 8 },
  { id: 60, name: 'camera', kind: 'component', placement: 'local', size: 0 },
  { id: 61, name: 'overlay', kind: 'component', placement: 'local', size: 0 },
  { id: 62, name: 'sprite', kind: 'component', placement: 'local', size: 0 },
];

const EXPECTED_CHAIN_SYSTEMS = [
  { id: 1, name: 'found', spawns: true, writes: [2, 10, 11, 12, 13, 14] },
  { id: 2, name: 'clock', spawns: false, writes: [1] },
  { id: 3, name: 'expire', spawns: true, writes: [30, 15, 17] },
  { id: 24, name: 'lapse', spawns: true, writes: [31] },
  { id: 4, name: 'auth', spawns: false, writes: [11] },
  { id: 5, name: 'join', spawns: true, writes: [10, 11, 12, 13, 14] },
  { id: 6, name: 'walk', spawns: false, writes: [12] },
  { id: 7, name: 'publish', spawns: true, writes: [20, 21] },
  { id: 8, name: 'bond', spawns: false, writes: [14, 16, 17] },
  { id: 9, name: 'open', spawns: true, writes: [30, 15, 13] },
  { id: 10, name: 'settle', spawns: false, writes: [30, 15, 13, 17] },
  { id: 11, name: 'fault', spawns: false, writes: [30, 15, 16, 14, 17] },
  { id: 20, name: 'access', spawns: false, writes: [18] },
  { id: 21, name: 'grant', spawns: true, writes: [18] },
  { id: 22, name: 'convene', spawns: true, writes: [31] },
  { id: 23, name: 'checkpoint', spawns: false, writes: [31] },
];

const EXPECTED_MATCH_SYSTEMS = [
  { id: 101, name: 'setup', spawns: true, writes: [40, 41, 42, 43, 44, 45, 46] },
  { id: 102, name: 'steer', spawns: false, writes: [44] },
  { id: 103, name: 'collect', spawns: true, writes: [45, 46] },
  { id: 104, name: 'respawn', spawns: true, writes: [46] },
  { id: 105, name: 'tick', spawns: false, writes: [40] },
];

const SYS = Object.fromEntries(EXPECTED_CHAIN_SYSTEMS.map((s) => [s.name, s.id]));
const TYPE_BY_ID = new Map(EXPECTED_TYPES.map((t) => [t.id, t]));
const SYS_BY_ID = new Map(EXPECTED_CHAIN_SYSTEMS.map((s) => [s.id, s]));

const encodeTypes = (ts) => list(ts.map((t) => cat(u16(t.id), blob(text.encode(t.name)), u8(KIND[t.kind]), u8(PLACEMENT[t.placement]), u32(t.size))));
const encodeSystems = (ss) => list(ss.map((s) => cat(u16(s.id), blob(text.encode(s.name)), u8(s.spawns ? 1 : 0), list(s.writes.map(u16)))));
const HARDCODED_TYPES_BYTES = encodeTypes(EXPECTED_TYPES);
const HARDCODED_CHAIN_SYS_BYTES = encodeSystems(EXPECTED_CHAIN_SYSTEMS);
const HARDCODED_MATCH_SYS_BYTES = encodeSystems(EXPECTED_MATCH_SYSTEMS);
const HARDCODED_REGISTRY_BYTES = cat(HARDCODED_TYPES_BYTES, HARDCODED_CHAIN_SYS_BYTES, HARDCODED_MATCH_SYS_BYTES);
const HARDCODED_REGISTRY_HASH = h('wc/registry', HARDCODED_REGISTRY_BYTES);

/** Decodes raw world bytes using ONLY the hard-coded independent schema. */
function decodeWorldIndependent(bytes, realm = 'chain') {
  const admitted = EXPECTED_TYPES.filter((t) => (realm === 'chain' ? t.placement === 'shared' || t.placement === 'committed' : t.placement === 'channel'));
  const r = new Reader(bytes);
  const next = r.u32();
  const live = r.many((x) => x.u32());
  const entitiesBytes = bytes.slice(0, r.at);
  const tables = new Map();
  const byKind = { component: [], resource: [], content: [], lease: [] };
  for (const t of admitted) {
    const start = r.at;
    assert.equal(r.u16(), t.id, `table id mismatch for ${t.name}`);
    const rows = new Map(r.many((x) => [x.u32(), x.take(t.size)]));
    tables.set(t.id, rows);
    byKind[t.kind].push(h('wc/table', bytes.slice(start, r.at)));
  }
  assert.ok(r.done, 'trailing world bytes');
  const roots = {
    entities: h('wc/entities', entitiesBytes),
    components: h('wc/components', ...byKind.component),
    resources: h('wc/resources', ...byKind.resource),
    content: h('wc/content', ...byKind.content),
    leases: h('wc/leases', ...byKind.lease),
    systems: h('wc/systems', realm === 'chain' ? HARDCODED_CHAIN_SYS_BYTES : HARDCODED_MATCH_SYS_BYTES),
    placement: h('wc/placement', HARDCODED_TYPES_BYTES),
  };
  roots.state = h('wc/state', roots.entities, roots.components, roots.resources, roots.content, roots.leases, roots.systems, roots.placement);
  return { next, live, tables, roots };
}

export { u16, EXPECTED_TYPES, EXPECTED_CHAIN_SYSTEMS, EXPECTED_MATCH_SYSTEMS, SYS, TYPE_BY_ID, SYS_BY_ID, HARDCODED_REGISTRY_BYTES, HARDCODED_REGISTRY_HASH, decodeWorldIndependent };
export const roots = (bytes, realm) => decodeWorldIndependent(bytes, realm).roots;

export const blockHash = (block) => h('wc/block', block.header, h('wc/txs', block.bytes.slice(block.header.length)));
/** A `nullify` covers only the view. The others also name a proposal: parent view and block hash. */
export const voteDigest = (chain, kind, view, parent = 0, hash = null) =>
  h(`wc/simplex/${['notarize', 'nullify', 'finalize'][kind]}`, chain, u32(view), ...(kind === 1 ? [] : [u32(parent), hash]));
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

/** A random board: both starts anywhere, `least` to `most` gems and up to 24 walls. */
export function randomTiles(r, least, most) {
  const tiles = new Uint8Array(64);
  const put = (t) => { let c = r(64); while (tiles[c]) c = (c + 1) % 64; tiles[c] = t; };
  put(2); put(3);
  for (let n = least + r(most - least + 1); n > 0; n--) put(4);
  for (let n = r(25); n > 0; n--) put(1);
  return tiles;
}
/** Any classic map: one to eight gems. */
export const randomMap = (r) => cat(MAP.slice(0, 4), randomTiles(r, 1, 8));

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
