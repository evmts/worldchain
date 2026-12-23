// The Blood node under a hostile network. Time is virtual and every run is seeded.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Msg, Reader, Refused, Tx, Vote, cat, hex, list, u8, u32, makeGenesis, name16, parseBlock, parseCertified, txMessage } from '../web/world.mjs';
import * as ref from './ref.mjs';
import { artifact, engine } from './solo.mjs';

const { NOTARIZE, NULLIFY, FINALIZE } = Vote;
const seeds = [0, 1, 2, 3].map((i) => ref.seedOf(`v${i}`));
const genesis = makeGenesis({ name: 'sim', artifact, registry: ref.h('wc/registry', engine.call(1)), epochMs: 500, validators: seeds.map(ref.publicKey), grants: [] });
const chain = ref.h('wc/genesis', genesis);
const join = (name) => engine.signTx(ref.seedOf(name), chain, Tx.JOIN, 0, name16(name));
const nothing = new Uint8Array();
const others = (i) => [0, 1, 2, 3].filter((j) => j !== i);

const NONE = { parent: 0, hash: new Uint8Array(32) };
const sig = (i, kind, view, p) => ref.sign(seeds[i], ref.voteDigest(chain, kind, view, p.parent, p.hash));
const vote = (i, kind, view, p = NONE) => cat(u8(Msg.VOTE), u8(kind), u32(view), u32(p.parent), p.hash, u8(i), sig(i, kind, view, p));
const certificate = (voters, kind, view, p = NONE) =>
  cat(u8(Msg.CERTIFICATE), u8(kind), u32(view), u32(p.parent), p.hash, list(voters.map((i) => cat(u8(i), sig(i, kind, view, p)))));

/** What a message says: its view, and for votes and certificates the kind and the proposal. */
function read(m) {
  const tag = m[0];
  if (tag === Msg.PROPOSAL) {
    const b = parseBlock(m.subarray(1));
    return { tag, kind: NOTARIZE, view: b.epoch, voter: b.proposer, p: { parent: b.rest.u32(), hash: ref.blockHash(b) } };
  }
  if (tag !== Msg.VOTE && tag !== Msg.CERTIFICATE) return { tag };
  const r = new Reader(m.subarray(1));
  return { tag, kind: r.u8(), view: r.u32(), p: { parent: r.u32(), hash: r.take(32) }, voter: tag === Msg.VOTE ? r.u8() : null };
}

class Conflict extends Error {}

/** Checks that finalized chains are prefixes of one another. */
function agree(logs) {
  for (const a of logs) for (const b of logs) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) throw new Conflict(`height ${i + 1}`);
  }
}

/** Every vote an honest validator let out, across all its crashes. */
class Ledger {
  constructor() { this.cast = new Map(); }
  add(i, { kind, view, p }) {
    const key = `${i}/${view}`, mine = this.cast.get(key) ?? {}, name = hex(p.hash) + p.parent;
    if (kind in mine) assert.equal(mine[kind], name, `validator ${i} signed two votes of kind ${kind} in view ${view}`);
    else {
      if (kind === NOTARIZE) assert.ok(!(NULLIFY in mine), `validator ${i} notarized view ${view} after nullifying it`);
      if (kind === FINALIZE) assert.ok(!(NULLIFY in mine), `validator ${i} finalized view ${view} after nullifying it`);
      if (kind === NULLIFY) assert.ok(!(FINALIZE in mine), `validator ${i} nullified view ${view} after finalizing it`);
    }
    this.cast.set(key, { ...mine, [kind]: name });
  }
}

class Sim {
  /**
   * `link(from, to, tick)` decides whether two nodes can talk and `drop(message)` loses what it
   * matches. Validators in `twins` run as two copies of one identity that share a key.
   */
  constructor({ seed, loss = 0, crash = 0, twins = [], link = () => true, drop = () => false }) {
    Object.assign(this, { r: ref.rng(seed), loss, crash, twins, link, drop, now: 1, queue: [], crashes: 0, equivocations: 0, ledger: new Ledger(), ended: new Map(), proposals: new Map() });
    this.nodes = seeds.map((_, i) => this.fresh(i));
    this.shadows = seeds.map((_, i) => (twins.includes(i) ? this.fresh(i) : null));
    this.honest = this.nodes.filter((_, i) => !twins.includes(i));
  }

  fresh(i) {
    const state = engine.nodeNew(genesis, i);
    return { state, saved: state, final: [], certs: [] };
  }

  /** Runs one step of `n`, which is validator `i` or its second copy. */
  handle(i, msg, n = this.nodes[i]) {
    let r;
    try { r = engine.nodeStep(n.state, this.now, msg, seeds[i]); } catch (e) {
      if (e instanceof Refused && e.why !== 'Trap') return;
      throw e;
    }
    const persist = r.actions[0]?.kind === 'persist';
    assert.equal(r.actions.filter((a) => a.kind === 'persist').length, persist ? 1 : 0);
    if (!persist) assert.ok(r.actions.every((a) => a.kind !== 'final'));
    // A crash comes before the write, or after it and before any message leaves.
    const roll = this.crash && this.r(100) < this.crash ? 1 + this.r(2) : 0;
    if (roll) this.crashes++;
    if (roll === 1 || roll === 2 && !persist) { n.state = n.saved; return; }
    n.state = r.node;
    if (persist) n.saved = r.node;
    for (const a of r.actions) if (a.kind === 'final') {
      assert.equal(a.height, n.final.length + 1);
      n.final.push(hex(ref.blockHash(parseCertified(a.cert))));
      n.certs.push(a.cert);
    }
    if (roll === 2) return;
    for (const a of r.actions) {
      if (a.kind === 'broadcast') { this.record(i, a.bytes); others(i).forEach((j) => this.send(i, j, a.bytes, n)); }
      if (msg.from === undefined) continue;
      if (a.kind === 'reply') this.send(i, msg.from, a.bytes, n);
      if (a.kind === 'replay') n.certs.slice(a.from, a.to).forEach((c) => this.send(i, msg.from, c, n));
    }
    agree(this.honest.map((n) => n.final));
  }

  /** Checks what leaves: honest votes obey the rules, and no view both ends and survives. */
  record(i, bytes) {
    const m = read(bytes);
    if (m.kind === undefined) return;
    if (m.tag === Msg.CERTIFICATE) {
      if (m.kind === NOTARIZE || this.twins.length > 1) return;
      const ends = this.ended.get(m.view) ?? m.kind;
      assert.equal(ends, m.kind, `view ${m.view} was both nullified and finalized`);
      this.ended.set(m.view, m.kind);
      return;
    }
    if (!this.twins.includes(i)) return this.ledger.add(i, m);
    if (m.tag !== Msg.PROPOSAL) return;
    const name = hex(m.p.hash), seen = this.proposals.get(m.view) ?? name;
    if (seen !== name) this.equivocations++;
    this.proposals.set(m.view, name);
  }

  /** Each tick puts every honest node in the view of one copy of a twin. */
  facing(i, j, n) { return !this.twins.includes(i) || this.twins.includes(j) || (this.sides >> j & 1) === (n === this.shadows[i] ? 1 : 0); }

  send(from, to, bytes, n) {
    if (!this.link(from, to, this.now) || !this.facing(from, to, n) || this.drop(bytes, from, to) || this.r(100) < this.loss) return;
    const m = bytes.slice();
    m.from = from;
    this.queue.push({ to, m });
    if (this.loss && this.r(10) === 0) this.queue.push({ to, m }); // duplicates
  }

  run(ticks) {
    while (ticks--) {
      this.now++;
      this.sides = this.r(16);
      for (const i of [0, 1, 2, 3]) {
        this.handle(i, nothing);
        if (this.shadows[i]) {
          // The copies want different blocks.
          for (const [n, name] of [[this.nodes[i], `x${this.now}`], [this.shadows[i], `y${this.now}`]]) if (this.poison) this.handle(i, txMessage(join(name)), n);
          this.handle(i, nothing, this.shadows[i]);
        }
      }
      for (let k = 0; this.queue.length && k < 5000; k++) {
        const { to, m } = this.queue.splice(this.r(this.queue.length), 1)[0]; // any order
        if (!this.twins.includes(to)) { this.handle(to, m); continue; }
        this.handle(to, m, (this.sides >> m.from & 1) ? this.shadows[to] : this.nodes[to]);
        if (this.poison && m[0] === Msg.PROPOSAL) this.signAnything(to, read(m));
      }
    }
  }

  /** Votes for, against and to finalize the same proposal, each to a random part of the network. */
  signAnything(i, { view, p }) {
    for (const [kind, on] of [[NOTARIZE, p], [NULLIFY, NONE], [FINALIZE, p]]) {
      const to = this.r(16);
      for (const j of others(i)) if (to >> j & 1) { const m = vote(i, kind, view, on); m.from = i; this.queue.push({ to: j, m }); }
    }
  }

  everyone(msg) { this.nodes.forEach((n, i) => { if (!this.twins.includes(i)) this.handle(i, msg); }); }
}

/** Repairs the network, then requires one state and every named player. */
const heal = (sim, players, ticks = 60) => {
  Object.assign(sim, { loss: 0, crash: 0, poison: false, link: () => true, drop: () => false });
  sim.run(ticks);
  const views = sim.honest.map((n) => engine.nodeView(n.state));
  for (const v of views) assert.deepEqual(engine.roots(v.final).state, engine.roots(views[0].final).state);
  const names = engine.lobby(views[0].final).players.map((p) => p.name);
  for (const p of players) assert.ok(names.includes(p), `${p} missing after healing: ${names}`);
  return views;
};

for (const part of [0, 1, 2]) {
  test(`loss, duplication, reordering and crashes keep agreement, then heal (seeds ${part * 5 + 1}-${part * 5 + 5})`, () => {
    for (let seed = part * 5 + 1; seed <= part * 5 + 5; seed++) {
      const sim = new Sim({ seed, loss: 15, crash: 6 });
      ['ann', 'bob', 'cat'].forEach((n) => sim.everyone(txMessage(join(n))));
      sim.run(25);
      assert.ok(sim.crashes > 5);
      heal(sim, []);
      sim.everyone(txMessage(join('dan')));
      heal(sim, ['dan'], 20);
    }
  });
}

test('a partition that moves around never splits the chain, and healing finalizes', () => {
  for (let seed = 1; seed <= 8; seed++) {
    const cut = ref.rng(seed + 100);
    const sides = Array.from({ length: 60 }, () => cut(16));
    const sim = new Sim({ seed, link: (a, b, t) => (sides[t % 60] >> a & 1) === (sides[t % 60] >> b & 1) });
    sim.everyone(txMessage(join('ann')));
    sim.run(40);
    heal(sim, ['ann']);
  }
});

for (const twin of [0, 1, 2, 3]) {
  test(`one equivocating validator cannot split the chain or stop it (validator ${twin})`, () => {
    let equivocations = 0;
    for (const seed of [4, 8, 12].map((s) => s + twin)) {
      const sim = new Sim({ seed, loss: seed % 2 ? 10 : 0, twins: [twin] });
      sim.poison = true;
      sim.everyone(txMessage(join('ann')));
      sim.run(30);
      equivocations += sim.equivocations;
      heal(sim, ['ann'], 80);
    }
    assert.ok(equivocations >= 6, `only ${equivocations} equivocations`);
  });
}

test('control: two equivocating validators do split the chain, and the checker sees it', () => {
  // Validators 2 and 3 run twice, once with validator 0 and once with validator 1.
  const worlds = [0, 1].map((h) => {
    const sim = new Sim({ seed: 1, link: (a, b) => a !== 1 - h && b !== 1 - h });
    sim.nodes.forEach((_, i) => sim.handle(i, txMessage(join(h ? 'left' : 'right'))));
    sim.run(16);
    return sim.nodes[h].final;
  });
  assert.ok(worlds.every((f) => f.length > 0));
  assert.throws(() => agree(worlds), Conflict);
});

test('two stopped validators halt finality; one does not', () => {
  const height = (dead) => {
    const sim = new Sim({ seed: 3, link: (a, b) => !dead.includes(a) && !dead.includes(b) });
    sim.everyone(txMessage(join('ann')));
    sim.run(16);
    return sim.nodes[0].final.length;
  };
  assert.ok(height([3]) > 0);
  assert.equal(height([2, 3]), 0);
});

test('a chain with nothing to do sends only statuses and enters no view', () => {
  const sim = new Sim({ seed: 5 });
  sim.everyone(txMessage(join('ann')));
  heal(sim, ['ann'], 5);
  const before = sim.nodes.map((n) => engine.nodeView(n.state));
  sim.drop = (m) => { assert.equal(m[0], Msg.STATUS); return false; };
  const { send } = Sim.prototype;
  sim.send = function (from, to, bytes, n) { this.drop(bytes); send.call(this, from, to, bytes, n); };
  sim.run(200);
  sim.nodes.forEach((n, i) => {
    const v = engine.nodeView(n.state);
    assert.deepEqual([v.view, v.height, v.hash], [before[i].view, before[i].height, before[i].hash]);
  });
});

test('a validator that never receives a proposal still finalizes every block', () => {
  const sim = new Sim({ seed: 6, drop: (m, _, to) => to === 0 && m[0] === Msg.PROPOSAL });
  for (const name of ['ann', 'bob', 'cat', 'dan', 'eve']) { sim.everyone(txMessage(join(name))); sim.run(4); }
  sim.run(4);
  assert.ok(sim.nodes[1].final.length >= 5);
  assert.deepEqual(sim.nodes[0].final, sim.nodes[1].final);
});

test('a long run of nullified views stays readable, heals and is then forgotten', () => {
  const sim = new Sim({ seed: 7, drop: (m) => m[0] === Msg.PROPOSAL });
  sim.everyone(txMessage(join('ann')));
  sim.run(400);
  const views = sim.nodes.map((n) => engine.nodeView(n.state));
  assert.ok(views.every((v) => v.height === 0 && v.view > 12), `views ${views.map((v) => v.view)}`);
  const long = sim.nodes[0].state.length;
  // An observer that starts now needs one status to see where the chain is.
  let late = engine.nodeNew(genesis);
  const ask = (now) => engine.nodeStep(late, now).actions.findLast((a) => a.kind === 'broadcast').bytes;
  for (const a of engine.nodeStep(sim.nodes[1].state, sim.now, ask(sim.now), seeds[1]).actions) if (a.kind === 'reply') late = engine.nodeStep(late, sim.now, a.bytes).node;
  assert.equal(engine.nodeView(late).view, views[1].view);
  heal(sim, ['ann'], 5);
  assert.ok(sim.nodes[0].state.length < long / 2);
});

test('a follower from genesis catches up through a validator, whatever it missed', () => {
  const sim = new Sim({ seed: 8, loss: 10 });
  for (const name of ['ann', 'bob', 'cat', 'dan', 'eve', 'fay']) { sim.everyone(txMessage(join(name))); sim.run(6); }
  heal(sim, []);
  const [n] = sim.nodes;
  let state = engine.nodeNew(genesis);
  for (let now = sim.now; now < sim.now + 3; now++) {
    const status = engine.nodeStep(state, now).actions.findLast((a) => a.kind === 'broadcast').bytes;
    for (const a of engine.nodeStep(n.state, now, status, seeds[0]).actions) {
      for (const m of a.kind === 'replay' ? n.certs.slice(a.from, a.to) : a.kind === 'reply' ? [a.bytes] : []) state = engine.nodeStep(state, now, m).node;
    }
  }
  const a = engine.nodeView(state), b = engine.nodeView(n.state);
  assert.ok(b.height > 2);
  assert.deepEqual([a.height, a.hash, a.view, a.final], [b.height, b.hash, b.view, b.final]);
});

/**
 * Drives validator 0 by hand. The other three votes come from here, so a test chooses exactly
 * which certificates exist. `me` sits after version, chain id, count and four keys.
 */
const ME = 4 + 32 + 4 + 4 * 32;
class Puppet {
  constructor(name) { this.now = 1; this.state = engine.nodeNew(genesis, 0); this.feed(txMessage(join(name))); }
  get view() { return engine.nodeView(this.state); }
  feed(msg) {
    const r = engine.nodeStep(this.state, this.now, msg, seeds[0]);
    this.state = r.node;
    return r.actions;
  }
  /** The proposal that this view's leader would make if it knew what validator 0 knows. */
  proposal() {
    const { view } = this.view, i = view % 4, state = this.state.slice();
    state[ME] = i;
    return engine.nodeStep(state, this.now, nothing, seeds[i]).actions.find((a) => a.bytes?.[0] === Msg.PROPOSAL)?.bytes;
  }
  /** One tick that notarizes a block without finalizing it. */
  notarized() {
    this.now++;
    const own = this.view.view % 4 === 0;
    const m = own ? this.feed(nothing).find((a) => a.bytes?.[0] === Msg.PROPOSAL)?.bytes : this.proposal();
    if (!m) return null;
    const { view, p } = read(m);
    if (!own) this.feed(m);
    this.feed(certificate([1, 2, 3], NOTARIZE, view, p));
    return { view, p };
  }
}

test('a full tree of unfinalized blocks stops signing, then drains on one finalization', () => {
  const v = new Puppet('ann');
  let last;
  for (let i = 1; i <= 128; i++) {
    last = v.notarized();
    assert.ok(last, `no proposal for height ${i}`);
  }
  assert.deepEqual([v.view.height, v.view.tipHeight], [0, 128]);
  const full = v.view.view;
  for (let i = 0; i < 4; i++) assert.equal(v.notarized(), null);
  assert.deepEqual([v.view.tipHeight, v.view.view], [128, full]);
  const finals = v.feed(certificate([1, 2, 3], FINALIZE, last.view, last.p)).filter((a) => a.kind === 'final');
  assert.deepEqual(finals.map((a) => a.height), Array.from({ length: 128 }, (_, i) => i + 1));
  // Only the head was finalized directly. The rest carry the notarizations that lead to it.
  assert.deepEqual(finals.map((a) => parseCertified(a.cert).kind), [...Array(127).fill(NOTARIZE), FINALIZE]);
  let follower = engine.nodeNew(genesis);
  for (const { cert } of finals) follower = engine.nodeStep(follower, v.now, cert).node;
  assert.deepEqual(engine.nodeView(follower).hash, v.view.hash);
});

test('mutated messages of every kind are refused or harmless', () => {
  const sim = new Sim({ seed: 9, loss: 20 });
  const kinds = new Map();
  const { send } = Sim.prototype;
  sim.send = function (from, to, bytes, n) { const k = `${bytes[0]}/${bytes[0] === Msg.VOTE || bytes[0] === Msg.CERTIFICATE ? bytes[1] : 0}`; kinds.set(k, bytes); send.call(this, from, to, bytes, n); };
  sim.everyone(txMessage(join('ann')));
  sim.run(30);
  kinds.set('3/0', sim.nodes[0].certs[0]);
  assert.deepEqual([...kinds.keys()].sort(), ['1/0', '2/0', '2/1', '2/2', '3/0', '4/0', '5/0', '6/0', '6/1', '6/2']);
  const r = ref.rng(10), base = engine.nodeNew(genesis, 0), before = engine.nodeView(base);
  for (const good of kinds.values()) for (let i = 0; i < 300; i++) {
    const m = good.slice(0, r(6) === 0 ? r(good.length) : good.length);
    for (let k = 0; k <= r(3); k++) if (m.length) m[r(m.length)] ^= 1 << r(8);
    if (hex(m) === hex(good) || m.length === 0) continue;
    try {
      const v = engine.nodeView(engine.nodeStep(base, 1, m, seeds[0]).node);
      assert.deepEqual([v.view, v.height, v.tipHash], [before.view, before.height, before.tipHash]);
    } catch (e) { assert.ok(e instanceof Refused && e.why !== 'Trap', String(e)); }
  }
});
