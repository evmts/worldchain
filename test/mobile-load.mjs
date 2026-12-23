// One deterministic saturation case, separate from the network traffic probe.
// Run with node test/mobile-load.mjs. Signing and state inspection are untimed.
import assert from 'node:assert/strict';
import { audit } from '../host/node.mjs';
import { FAULTED, Reader, Refused, Tx, cat, name16, parseCertified, publishBody, u32, hex } from '../web/world.mjs';
import { artifact, engine, playOut, seated } from './solo.mjs';
import { MAP, seedOf } from './ref.mjs';

const c = seated();
const result = engine.sessionSettle(playOut(c.session(), i => [1 + i % 4, 1 + i * 3 % 4]));
for (let i = 0; i < 253; i++) {
  const who = 'p' + i;
  c.send(c.tx(who, Tx.JOIN, 0, name16(who)));
  if ((i + 1) % 60 === 0 || i === 252) c.advance(1);
}
assert.equal(c.lobby().players.length, 256);
assert.equal(c.view().pool, 0);
// Add three leases. Each of the four games has both a signed final result
// and a contradictory tick from the hub. Together they can fill all reserves.
const openings = [], world = c.view().final;
for (let i = 0; i < 6; i += 2) {
  const names = ['p' + i, 'p' + (i + 1)];
  const seats = names.map(name => c.lobby().players.find(p => p.name === name).entity);
  const opening = engine.pair(c.chain, world, 1, 4, seats);
  const sigs = [...names, 'hub'].map(name => engine.openSign(seedOf(name), c.chain, world, opening, MAP));
  c.send(engine.witnessTx(Tx.OPEN, cat(opening, ...sigs)));
  openings.push({ opening, player: seedOf(names[0]) });
}
c.advance(1);
const settlements = [result], faults = [];
function evidence(disputed, settlement) {
  return engine.sessionCompare(engine.sessionTick(c.hub, disputed).session, new Reader(settlement.slice(37)).blob());
}
faults.push(evidence(c.session(), result));
for (const { opening, player } of openings) {
  const id = hex(engine.openId(opening));
  const lease = c.lobby().leases.find(l => hex(l.id) === id);
  const session = engine.sessionNew(c.view().final, lease.entity, opening, MAP);
  const settled = engine.sessionSettle(playOut(session, () => [0, 0]));
  settlements.push(settled);
  const other = engine.sessionOffer(session, 0, 0, 4, engine.sessionAct(player, session, 0, 4));
  faults.push(evidence(other, settled));
}
const first = c.certs.length;
const publish = i => c.tx('hub', Tx.PUBLISH, 3 + i, publishBody(engine, 1, u32(i)));
const regular = Array.from({ length: 120 }, (_, i) => publish(i));
const txs = [...regular, ...settlements, ...faults];
const timed = f => {
  const start = performance.now();
  f();
  return Math.round(performance.now() - start);
};
const admissionMs = timed(() => { for (const tx of txs) c.send(tx); });
assert.equal(c.view().pool, 128);
assert.throws(() => c.send(publish(120)), e => e instanceof Refused && e.why === 'Full');
const finalizeMs = Array.from({ length: 3 }, () => timed(() => c.advance(1)));
assert.equal(c.view().pool, 0);
assert.deepEqual(c.lobby().leases.map(l => l.status), Array(4).fill(FAULTED));
assert.equal(c.lobby().players[0].hub.settled, 4);
assert.equal(c.lobby().players[0].hub.faults, 4);
const blocks = c.certs.slice(first).map(parseCertified);
assert.deepEqual(blocks[0].txs.slice(0, 8).map(t => t.bytes), [...settlements, ...faults]);
assert.deepEqual(blocks.flatMap(b => b.txs.map(t => t.bytes)), [...settlements, ...faults, ...regular]);
const blockBytes = blocks.map(b => b.txs.reduce((total, t) => total + t.bytes.length, 0));
assert.ok(blockBytes.every(n => n <= 8192));
let verified;
const replayMs = timed(() => { verified = audit(engine, c.genesis, c.certs); });
assert.deepEqual(verified.final, c.view().final);
console.log(JSON.stringify({ engine: hex(artifact), runtime: process.version, arch: process.arch,
  players: 256, pool: txs.length, settlements: settlements.length, faults: faults.length, admissionMs, finalizeMs, blockBytes, replayBlocks: c.certs.length,
  replayMs, peakProcessKiB: process.resourceUsage().maxRSS }, null, 2));
