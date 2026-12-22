// The Blood node under a hostile network. Time is virtual and every run is seeded.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Msg, Refused, Tx, cat, hex, u8, u32, makeGenesis, name16, parseBlock, parseCertified, txMessage } from '../web/world.mjs';
import * as ref from './ref.mjs';
import { artifact, engine } from './solo.mjs';

const seeds = [0, 1, 2, 3].map((i) => ref.seedOf(`v${i}`));
const genesis = makeGenesis({ name: 'sim', artifact, registry: ref.h('wc/registry', engine.call(1)), epochMs: 500, validators: seeds.map(ref.publicKey), grants: [] });
const chain = ref.h('wc/genesis', genesis);
const join = (name) => engine.signTx(ref.seedOf(name), chain, Tx.JOIN, 0, name16(name));

class Conflict extends Error {}

/** Checks that finalized chains are prefixes of one another. */
function agree(logs) {
  for (const a of logs) for (const b of logs) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) throw new Conflict(`height ${i + 1}`);
  }
}

class Sim {
  /** `link(from, to, epoch)` decides whether two nodes can talk. */
  constructor({ seed, loss = 0, crash = 0, byzantine = [], link = () => true }) {
    Object.assign(this, { r: ref.rng(seed), loss, crash, byzantine, link, epoch: 1, queue: [], crashes: 0, equivocations: 0 });
    this.nodes = seeds.map((_, i) => ({ state: engine.nodeNew(genesis, i), final: [] }));
    this.honest = this.nodes.filter((_, i) => !byzantine.includes(i));
  }

  handle(i, msg) {
    const n = this.nodes[i];
    let r;
    try { r = engine.nodeStep(n.state, this.epoch, msg, seeds[i]); } catch (e) {
      if (e instanceof Refused) return;
      throw e;
    }
    // A crash hits one of three places: before the write, after it, or not at all.
    const roll = this.crash && this.r(100) < this.crash ? 1 + this.r(2) : 0;
    if (roll) this.crashes++;
    if (roll === 1) return;
    n.state = r.node;
    for (const a of r.actions) if (a.kind === 'final') { assert.equal(a.height, n.final.length + 1); n.final.push(hex(ref.blockHash(parseCertified(a.cert)))); n.certs = [...(n.certs ?? []), a.cert]; }
    if (roll === 2) return;
    for (const a of r.actions) {
      if (a.kind === 'broadcast') seeds.forEach((_, j) => { if (j !== i) this.send(i, j, a.bytes); });
      if (a.kind === 'reply' && msg.from !== undefined) this.send(i, msg.from, a.bytes);
      if (a.kind === 'replay' && msg.from !== undefined) n.certs.slice(a.from, a.to).forEach((c) => this.send(i, msg.from, c));
    }
    if (roll === 0) agree(this.honest.map((n) => n.final));
  }

  send(from, to, bytes) {
    if (!this.link(from, to, this.epoch) || this.r(100) < this.loss) return;
    const m = bytes.slice();
    m.from = from;
    this.queue.push({ to, m });
    if (this.loss && this.r(10) === 0) this.queue.push({ to, m }); // duplicates
  }

  run(epochs) {
    while (epochs--) {
      this.epoch++;
      for (let i = 0; i < 4; i++) {
        if (this.byzantine.includes(i)) this.equivocate(i); else this.handle(i, new Uint8Array());
      }
      for (let k = 0; this.queue.length && k < 5000; k++) {
        const { to, m } = this.queue.splice(this.r(this.queue.length), 1)[0]; // any order
        if (this.byzantine.includes(to)) this.voteForAnything(to, m); else this.handle(to, m);
      }
    }
  }

  /** As leader, signs two different blocks and shows each to a different half. */
  equivocate(i) {
    if (this.epoch % 4 !== i) return;
    const base = this.honest[this.r(this.honest.length)].state.slice();
    base[164] = i; // `me`
    base.set(u32(this.epoch - 1), 165); // `epoch`
    base.set(u32(0), 169); // `voted`
    [`x${this.epoch}`, `y${this.epoch}`].forEach((name, half) => {
      try {
        const a = engine.nodeStep(base, this.epoch - 1, txMessage(join(name)));
        const b = engine.nodeStep(a.node, this.epoch, new Uint8Array(), seeds[i]);
        for (const x of b.actions) {
          if (x.kind !== 'broadcast' || x.bytes[0] !== Msg.PROPOSAL) continue;
          this.equivocations++;
          [0, 1, 2, 3].filter((j) => j !== i && j % 2 === half).forEach((j) => this.send(i, j, x.bytes));
        }
      } catch (e) { if (!(e instanceof Refused)) throw e; }
    });
  }

  voteForAnything(i, m) {
    if (m[0] !== Msg.PROPOSAL) return;
    const b = parseBlock(m.subarray(1));
    const hash = ref.blockHash(b);
    const vote = cat(u8(Msg.VOTE), u32(b.epoch), hash, u8(i), ref.sign(seeds[i], ref.voteDigest(chain, b.epoch, hash)));
    [0, 1, 2, 3].forEach((j) => { if (j !== i) this.send(i, j, vote); });
  }
}

const settle = (sim, players) => {
  sim.loss = 0; sim.crash = 0; sim.link = () => true;
  sim.run(14);
  const views = sim.honest.map((n) => engine.nodeView(n.state));
  for (const v of views) assert.deepEqual(engine.roots(v.final).state, engine.roots(views[0].final).state);
  const names = engine.lobby(views[0].final).players.map((p) => p.name);
  for (const p of players) assert.ok(names.includes(p), `${p} missing after healing: ${names}`);
};

for (const part of [0, 1, 2]) {
  test(`loss, duplication, reordering and crashes keep agreement, then heal (seeds ${part * 5 + 1}-${part * 5 + 5})`, { concurrency: true }, () => {
    for (let seed = part * 5 + 1; seed <= part * 5 + 5; seed++) {
      const sim = new Sim({ seed, loss: 15, crash: 6 });
      ['ann', 'bob', 'cat'].forEach((n) => sim.nodes.forEach((_, i) => sim.handle(i, txMessage(join(n)))));
      sim.run(25);
      assert.ok(sim.crashes > 5);
      settle(sim, []);
      sim.nodes.forEach((_, i) => sim.handle(i, txMessage(join('dan'))));
      settle(sim, ['dan']);
    }
  });
}

test('a partition that moves around never splits the chain, and healing finalizes', () => {
  for (let seed = 1; seed <= 6; seed++) {
    const cut = ref.rng(seed + 100);
    const sides = Array.from({ length: 60 }, () => cut(16));
    const sim = new Sim({ seed, link: (a, b, e) => (sides[e % 60] >> a & 1) === (sides[e % 60] >> b & 1) });
    sim.nodes.forEach((_, i) => sim.handle(i, txMessage(join('ann'))));
    sim.run(24);
    settle(sim, ['ann']);
  }
});

test('one equivocating validator cannot split the chain or stop it', () => {
  for (let seed = 1; seed <= 8; seed++) {
    const sim = new Sim({ seed, loss: seed % 2 ? 10 : 0, byzantine: [seed % 4] });
    sim.nodes.forEach((_, i) => { if (i !== seed % 4) sim.handle(i, txMessage(join('ann'))); });
    sim.run(24);
    assert.ok(sim.equivocations >= 4, `only ${sim.equivocations} equivocations`);
    settle(sim, ['ann']);
  }
});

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
    sim.nodes.forEach((_, i) => sim.handle(i, txMessage(join('ann'))));
    sim.run(16);
    return sim.nodes[0].final.length;
  };
  assert.ok(height([3]) > 0);
  assert.equal(height([2, 3]), 0);
});
