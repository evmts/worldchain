// One deterministic saturation case, separate from the network traffic probe.
// Run with node test/mobile-load.mjs. Signing and state inspection are untimed.
import assert from 'node:assert/strict';
import { audit } from '../host/node.mjs';
import { Refused, SETTLED, Tx, name16, parseCertified, publishBody, u32, hex } from '../web/world.mjs';
import { artifact, engine, playOut, seated } from './solo.mjs';

const c = seated();
const result = engine.sessionSettle(playOut(c.session(), i => [1 + i % 4, 1 + i * 3 % 4]));
for (let i = 0; i < 253; i++) {
  const who = 'p' + i;
  c.send(c.tx(who, Tx.JOIN, 0, name16(who)));
  if ((i + 1) % 60 === 0 || i === 252) c.advance(1);
}
assert.equal(c.lobby().players.length, 256);
assert.equal(c.view().pool, 0);
const first = c.certs.length;
const publish = i => c.tx('hub', Tx.PUBLISH, 3 + i, publishBody(engine, 1, u32(i)));
const txs = [...Array.from({ length: 127 }, (_, i) => publish(i)), result];
const timed = f => {
  const start = performance.now();
  f();
  return Math.round(performance.now() - start);
};
const admissionMs = timed(() => { for (const tx of txs) c.send(tx); });
assert.equal(c.view().pool, 128);
assert.throws(() => c.send(publish(127)), e => e instanceof Refused && e.why === 'Full');
const finalizeMs = Array.from({ length: 3 }, () => timed(() => c.advance(1)));
assert.equal(c.view().pool, 0);
assert.equal(c.lobby().leases[0].status, SETTLED);
const blocks = c.certs.slice(first).map(parseCertified);
assert.deepEqual(blocks.flatMap(b => b.txs.map(t => t.bytes)), txs);
const blockBytes = blocks.map(b => b.txs.reduce((total, t) => total + t.bytes.length, 0));
assert.ok(blockBytes.every(n => n <= 8192));
let verified;
const replayMs = timed(() => { verified = audit(engine, c.genesis, c.certs); });
assert.deepEqual(verified.final, c.view().final);
console.log(JSON.stringify({ engine: hex(artifact), runtime: process.version, arch: process.arch,
  players: 256, pool: txs.length, admissionMs, finalizeMs, blockBytes, replayBlocks: c.certs.length,
  replayMs, peakProcessKiB: process.resourceUsage().maxRSS }, null, 2));
