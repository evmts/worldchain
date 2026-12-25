// The hosted network keeps votes, history and signed ticks in Durable Object SQLite. These tests
// run cloud/state.mjs and cloud/operator.mjs on a real SQLite file and pull the plug between writes.
// journal.test.mjs and net-recovery.test.mjs cover the same promises for the disk host.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { StoredNode } from '../cloud/state.mjs';
import { makeOperator, route } from '../cloud/operator.mjs';
import { READY_MS } from '../host/operator.mjs';
import { audit } from '../host/node.mjs';
import { Msg, Refused, Tx, Vote, blob, cat, hex, list, makeGenesis, name16, parseBlock, parseCertified, parseOpening, publishBody, txMessage, u8, u32, unb64, unframes } from '../web/world.mjs';
import * as ref from './ref.mjs';
import { artifact, engine, solo } from './solo.mjs';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-cloud-'));
const open = new Set();
let files = 0;
const newFile = () => path.join(scratch, `${files++}.sqlite`);
test.after(() => { for (const s of open) s.crash(); fs.rmSync(scratch, { recursive: true, force: true }); });

/** The part of `ctx.storage` that the hosted code uses. `fail` runs before each write and around each commit. */
class Storage {
  constructor(file, fail = () => {}) {
    Object.assign(this, { file, fail, failed: false, db: new DatabaseSync(file) });
    this.sql = { exec: (query, ...values) => this.exec(query, values) };
    open.add(this);
  }
  exec(query, values) {
    if (/^\s*(INSERT|DELETE|UPDATE)/i.test(query)) this.fail('write');
    const rows = this.db.prepare(query).all(...values.map((v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v)));
    // Durable Objects return a BLOB as an ArrayBuffer.
    for (const row of rows) for (const k in row) if (row[k] instanceof Uint8Array) row[k] = row[k].slice().buffer;
    return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() };
  }
  transactionSync(f) {
    this.db.exec('BEGIN');
    try { f(); this.fail('commit'); } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    this.db.exec('COMMIT');
    this.fail('committed');
  }
  /** Until this resolves, a write may still be lost with the machine. After a failure every later write is. */
  async sync() {
    try { await this.gate; } catch (e) { this.failed = true; throw e; }
    if (!this.failed) fs.copyFileSync(this.file, `${this.file}.durable`);
  }
  /** Ends the process. */
  crash() { if (open.delete(this)) this.db.close(); return this.file; }
  /** Ends the machine as well: only synced writes survive. */
  lose() { this.crash(); const file = newFile(); fs.copyFileSync(`${this.file}.durable`, file); return file; }
}

const seed = ref.seedOf('v0');
const keys = [0, 1, 2, 3].map((i) => ref.publicKey(ref.seedOf(`v${i}`)));
const make = (name, validators) => makeGenesis({ name, artifact, registry: ref.h('wc/registry', engine.call(1)), epochMs: 500, validators, grants: [] });
const genesis = make('cloud', keys.slice(0, 1)), four = make('cloud-4', keys);
const chain = ref.h('wc/genesis', genesis);
/** The only validator of its chain: whatever it proposes is final in the same step. */
const alone = (storage) => new StoredNode({ storage, engine, genesis, me: 0, seed });
/** Validator 1 of four, the first leader. Alone it can vote but finalize nothing. */
const leader = (storage) => new StoredNode({ storage, engine, genesis: four, me: 1, seed: ref.seedOf('v1') });
const joinFour = (name) => txMessage(engine.signTx(ref.seedOf(name), ref.h('wc/genesis', four), Tx.JOIN, 0, name16(name)));
const proposals = (out) => out.broadcast.filter((b) => b[0] === Msg.PROPOSAL);

const TXS = [
  txMessage(engine.signTx(ref.seedOf('a'), chain, Tx.JOIN, 0, name16('ann'))),
  ...[4, 4, 4, 2, 2].map((way, i) => txMessage(engine.signTx(ref.seedOf('a'), chain, Tx.WALK, i + 1, u8(way)))),
];
const history = (s) => s.sql.exec('SELECT height, cert FROM history ORDER BY height').toArray().map((r) => ({ height: r.height, cert: new Uint8Array(r.cert) }));

test('a hosted validator that loses power after a vote repeats that vote and never casts another', () => {
  const s = new Storage(newFile());
  const [cast] = proposals(leader(s).handle(1, joinFour('ann')));
  assert.ok(cast, 'the first leader proposes');
  // The object stops without a clean end. Peers may or may not have the vote.
  const again = leader(new Storage(s.crash()));
  assert.equal(again.view().height, 0, 'nothing is final, so only the vote record can hold the promise');
  // It has something else to propose now, but it already spoke in this view.
  assert.deepEqual(proposals(again.handle(1, joinFour('bob'))), []);
  assert.deepEqual(proposals(again.handle(2)), [cast]);
});

test('a hosted validator commits its vote and finalized history together, whichever write fails', () => {
  // A follower keeps resending each transaction until it is final, so a lost step is repeated.
  const script = TXS.flatMap((_, e) => [...TXS.slice(0, e + 1).map((m) => [e + 1, m]), [e + 1]]);
  const feed = (n, [now, m]) => { try { return n.handle(now, m); } catch (e) { if (!(e instanceof Refused)) throw e; return null; } };
  let points = 0;
  const kinds = [];
  const clean = alone(new Storage(newFile(), (at) => { points++; kinds.push(at); }));
  for (const s of script) feed(clean, s);
  const want = history(clean);
  assert.deepEqual(want.map((r) => r.height), [1, 2, 3, 4, 5, 6]);
  assert.equal(engine.lobby(clean.view().final).players[0].nonce, 6);

  for (let kill = 0; kill < points; kill++) {
    // An object also survives a refused transaction, but not one with an unknown outcome.
    for (const reboot of kinds[kill] === 'committed' ? [true] : [true, false]) {
      const label = `${kinds[kill]} ${kill}, ${reboot ? 'new' : 'same'} object`;
      let left = kill, killed = 0;
      let s = new Storage(newFile(), () => { if (left-- === 0) { killed++; throw new Error('killed'); } });
      const heard = new Map(); // What left the machine, by view.
      const boot = () => { try { return alone(s); } catch (e) { if (e.message !== 'killed') throw e; s = new Storage(s.crash()); return alone(s); } };
      let n = boot();
      for (const step of script) {
        let out;
        try { out = feed(n, step); } catch (e) {
          if (e.message !== 'killed') throw e;
          if (reboot) { s = new Storage(s.crash()); n = alone(s); }
          assert.equal(n.view().height, history(s).length, `${label}: vote record and history disagree`);
          out = feed(n, step);
        }
        for (const b of out ? proposals(out) : []) {
          const block = parseBlock(b.subarray(1)), hash = hex(ref.blockHash(block));
          assert.equal(heard.get(block.epoch) ?? hash, hash, `${label}: two blocks in view ${block.epoch}`);
          heard.set(block.epoch, hash);
        }
      }
      assert.equal(killed, 1, `${label}: the kill never happened`);
      assert.ok(heard.size >= 5, `${label}: at most the killed step goes unheard`);
      s.crash();
      const last = alone(s = new Storage(s.file)); // A final restart must accept what is stored.
      assert.deepEqual(history(s).map((r) => r.height), [1, 2, 3, 4, 5, 6], label);
      const replayed = audit(engine, genesis, history(s).map((r) => r.cert));
      assert.deepEqual(replayed.hash, last.view().hash, label);
      assert.deepEqual(ref.roots(replayed.final).state, ref.roots(clean.view().final).state, label);
      s.crash();
    }
  }
});

test('a vote record larger than one row is read back whole, and a smaller one replaces all of it', () => {
  // Storage never looks inside a state, so any bytes will do. A Durable Object refuses rows over 2 MB.
  const bytes = (n, k) => Uint8Array.from({ length: n }, (_, i) => (i * k + (i >> 8)) & 255);
  const big = bytes(2_500_001, 7), small = bytes(700_000, 11);
  const fake = (first, next) => ({
    nodeNew: () => first,
    nodeView: () => ({ chain: new Uint8Array(32), height: 0 }),
    nodeStep: () => ({ node: next, actions: [{ kind: 'persist' }] }),
  });
  const s = new Storage(newFile());
  const n = new StoredNode({ storage: s, engine: fake(new Uint8Array(1), big), genesis });
  const stored = () => new StoredNode({ storage: s, engine: fake(new Uint8Array(1)), genesis }).state;
  n.handle(1);
  assert.ok(Buffer.from(stored()).equals(big));
  assert.ok(s.sql.exec('SELECT max(length(data)) AS n FROM snapshot').toArray()[0].n < 2_000_000);
  n.engine = fake(null, small);
  n.handle(2);
  assert.ok(Buffer.from(stored()).equals(small));
});

test('a hosted node refuses to vote on a missing record, a shorter history, another chain or another role', () => {
  const grown = () => { const s = new Storage(newFile()), n = alone(s); TXS.forEach((m, i) => n.handle(i + 1, m)); return s; };
  const s = grown();
  assert.throws(() => new StoredNode({ storage: s, engine, genesis }), /identity/, 'an observer opened a voting record');
  assert.throws(() => new StoredNode({ storage: s, engine, genesis: make('other', keys.slice(0, 1)), me: 0, seed }), /origin/);
  assert.equal(alone(s).view().height, 6, 'a refusal changes nothing');
  s.db.exec('DELETE FROM history WHERE height = 6');
  assert.throws(() => alone(s), /disagree/);
  const lost = grown();
  lost.db.exec('DELETE FROM snapshot');
  assert.throws(() => alone(lost), /Missing vote record/);
});

test('a history answer from a hosted node never stops inside a finality batch', () => {
  const s = new Storage(newFile()), n = alone(s);
  n.handle(1, TXS[0]);
  const [{ cert: final }] = history(s), b = parseCertified(final);
  // The same block with a notarization instead of a finalization.
  const digest = ref.voteDigest(chain, Vote.NOTARIZE, b.epoch, b.parentView, ref.blockHash(b));
  const inner = cat(u8(Msg.CERTIFIED), b.bytes, u32(b.parentView), u8(Vote.NOTARIZE), list([cat(u8(0), ref.sign(seed, digest))]));
  const page = (certs, from) => {
    s.db.exec('DELETE FROM history');
    s.transactionSync(() => certs.forEach((c, i) => s.sql.exec('INSERT INTO history VALUES (?, ?)', i + 1, c)));
    return n.replay(from, certs.length).map((c) => parseCertified(c).kind);
  };
  const two = [...Array(199).fill(inner), final, ...Array(199).fill(inner), final];
  const whole = page(two, 0);
  assert.deepEqual([whole.length, whole.at(-1)], [400, Vote.FINALIZE]);
  assert.equal(page(two, 200).length, 200, '`from` is a height the asker already has');
  assert.equal(page(Array(600).fill(final), 0).length, 256);
});

/** A chain with a bonded hub (entity 1), ann (2), bob (3) and a map (4), and its hosted hub. */
function hosted() {
  const c = solo();
  c.send(c.tx('hub', Tx.BOND, 1, u32(500)));
  c.send(c.tx('a', Tx.JOIN, 0, name16('ann')));
  c.send(c.tx('b', Tx.JOIN, 0, name16('bob')));
  c.send(c.tx('hub', Tx.PUBLISH, 2, publishBody(engine, 0, ref.MAP)));
  c.advance(4);
  let now = 1_000_000;
  const start = (file) => {
    const storage = new Storage(file);
    const node = new StoredNode({ storage, engine, genesis: c.genesis });
    const learn = () => { for (const cert of c.certs.slice(node.view().height)) node.handle(parseCertified(cert).epoch, cert); };
    learn();
    const op = makeOperator({ engine, genesis: c.genesis, seed: c.hub, node, peers: ['solo'], map: ref.MAP, shell: '', storage, tickMs: 100, now: () => now });
    op.runtime.deliver = (_, m) => { if (m[0] === Msg.TX) try { c.send(m.subarray(5)); } catch (e) { if (!(e instanceof Refused)) throw e; } };
    const request = (target, body) => route(op, new Request(`https://hub.example/${target}`, body && { method: 'POST', body: JSON.stringify(body) }));
    return {
      op, storage, learn, request,
      post: async (head, body) => { const r = await request(head, body); assert.equal(r.status, 200, `${head}: ${await r.clone().text()}`); return r; },
      pulse: (ms = 0) => op.pulse(now += ms),
      /** Everything one player's event stream has carried so far, by event name. */
      async listen(who) {
        const seen = [], reader = (await request(`stream?who=${who}`)).body.getReader(), text = new TextDecoder();
        (async () => {
          for (let rest = ''; ;) {
            const { done, value } = await reader.read();
            if (done) return;
            const parts = (rest + text.decode(value, { stream: true })).split('\n\n');
            rest = parts.pop();
            for (const p of parts) { const m = p.match(/^event: (.*)\ndata: (.*)$/); if (m) seen.push({ event: m[1], ...JSON.parse(m[2]) }); }
          }
        })().catch(() => {});
        return (event) => seen.filter((e) => e.event === event);
      },
    };
  };
  return { c, start };
}
/** Lets every settled promise and stream read run. */
const settle = () => new Promise((ok) => setImmediate(() => setImmediate(ok)));

test('no player holds a tick that a restarted hosted hub could sign differently', async (t) => {
  t.mock.method(console, 'error', () => {}); // `route` reports the failed write below.
  const { c, start } = hosted();
  let hub = start(newFile());
  let heard = await hub.listen(2);
  for (const who of [2, 3]) await hub.post('queue', { who });
  await hub.pulse(250);
  await settle();
  const [offer] = heard('offer'), opening = unb64(offer.opening), id = offer.id;
  // The hub seats its two players in either order.
  const seats = parseOpening(opening).seats.map((e) => ref.seedOf({ 2: 'a', 3: 'b' }[e]));
  for (const seat of [0, 1]) await hub.post('sign', { id, seat, sig: hex(engine.openSign(seats[seat], c.chain, c.view().final, opening, ref.MAP)) });
  c.advance(4);
  hub.learn();
  await hub.pulse(250);
  const lease = engine.lobby(c.view().final).leases[0];
  assert.equal(hex(lease.id), id);
  let session = engine.sessionNew(c.view().final, lease.entity, opening, ref.MAP); // The player's copy.
  const act = (action) => hub.post('act', { id, seat: 0, base: engine.sessionView(session).tick, action, sig: hex(engine.sessionAct(seats[0], session, 0, action)) });
  const ticksOver = async () => unframes(new Uint8Array(await (await hub.request(`ticks/${id}`)).arrayBuffer()));
  const readyUp = async () => { for (const seat of [0, 1]) await hub.post('ready', { id, seat }); };

  // The hub signs its first tick with ann's move, but the disk has not confirmed it.
  await act(4);
  await readyUp();
  const disk = Promise.withResolvers();
  hub.storage.gate = disk.promise;
  const pulse = hub.pulse(100);
  pulse.catch(() => {}); // Checked below.
  const asked = hub.request(`ticks/${id}`).then((r) => r.status);
  let answered = false;
  asked.then(() => { answered = true; });
  await settle();
  const signed = hub.op.matches.get(id).ticks[0];
  assert.equal(hub.op.matches.get(id).ticks.length, 1, 'the hub signed a tick');
  assert.deepEqual(heard('tick'), [], 'streamed before it was durable');
  assert.equal(answered, false, '/ticks answered before it was durable');

  // The write fails. That tick is lost, and so is every event after it.
  disk.reject(new Error('disk failed'));
  await assert.rejects(pulse, /disk failed/);
  assert.equal(await asked, 500);
  hub.storage.gate = undefined;
  await assert.rejects(hub.pulse(100), /disk failed/);
  await settle();
  assert.deepEqual(heard('tick'), [], 'streamed after a failed write');

  // The next machine never saw the move, so it signs another first tick. Nobody holds the old one.
  hub = start(hub.storage.lose());
  heard = await hub.listen(2);
  assert.deepEqual(await ticksOver(), []);
  await hub.pulse(READY_MS); // Nobody is ready, and the match resumes anyway.
  await hub.pulse(100);
  await settle();
  const [first] = heard('tick').map((e) => unb64(e.tick));
  assert.notDeepEqual(first, signed);
  session = engine.sessionCommit(session, first);
  // Control: with both, a player could prove a fork and take the hub's stake. A refusal throws.
  engine.sessionCompare(session, cat(u32(lease.entity), blob(ref.MAP), blob(signed.slice(4, 6)), u32(0), u32(0), signed.slice(166)));

  // A tick that did reach a player outlives the machine, and play goes on from it.
  hub = start(hub.storage.lose());
  heard = await hub.listen(2);
  assert.deepEqual(await ticksOver(), [first]);
  await readyUp();
  await act(4);
  await hub.pulse(100);
  await settle();
  const [second] = heard('tick').map((e) => unb64(e.tick));
  session = engine.sessionCommit(session, second);
  assert.equal(engine.sessionView(session).tick, 2);
  assert.deepEqual(await ticksOver(), [first, second]);
});
