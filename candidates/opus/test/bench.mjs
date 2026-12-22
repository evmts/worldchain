// Prints the costs quoted in README.md: node test/bench.mjs
import { Tx, name16 } from '../web/world.mjs';
import * as ref from './ref.mjs';
import { engine, playOut, seated, solo } from './solo.mjs';

const time = (name, n, f) => {
  const xs = Array.from({ length: n }, () => { const t = performance.now(); f(); return performance.now() - t; }).sort((a, b) => a - b);
  console.log(name.padEnd(46), 'median', xs[n >> 1].toFixed(2).padStart(7), 'ms   p95', xs[Math.floor(n * 0.95)].toFixed(2).padStart(7), 'ms');
};
const seed = ref.seedOf('a'), digest = ref.seedOf('m'), sig = ref.sign(seed, digest), key = ref.publicKey(seed);
time('empty call in a fresh instance', 200, () => engine.contentDigest(digest));
time('Ed25519 verification', 200, () => engine.verify(key, digest, sig));

const c = seated();
const done = playOut(c.session(), (i) => [1 + (i % 4), 1 + (i * 3 % 4)]);
const tx = engine.sessionSettle(done);
console.log('settlement transaction'.padEnd(46), tx.length, 'bytes');
const late = playOut(c.session(), (i) => [1 + (i % 4), 1 + (i * 3 % 4)], 63);
const next = engine.sessionTick(ref.seedOf('hub'), late).tick;
time('seat verifies and replays the last tick', 50, () => engine.sessionCommit(late, next));
time('validator replays and admits a settlement', 20, (() => { const chains = Array.from({ length: 20 }, seated); return () => chains.pop().send(tx); })());

const big = solo();
for (let i = 0; i < 255; i += 60) {
  for (let k = i; k < Math.min(255, i + 60); k++) big.send(engine.signTx(ref.seedOf(`p${k}`), big.chain, Tx.JOIN, 0, name16(`p${k}`)));
  big.advance(3);
}
const full = big.view().final;
console.log('full lobby'.padEnd(46), engine.lobby(full).players.length, 'players,', full.length, 'bytes of state');
time('all roots of a full lobby', 50, () => engine.roots(full));
