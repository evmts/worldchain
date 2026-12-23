import assert from 'node:assert/strict';
import test from 'node:test';
import { audit } from '../host/node.mjs';
import { Engine, Refused, SETTLED, Tx, cat, parseCertified } from '../web/world.mjs';
import { MAP, rng, seedOf } from './ref.mjs';
import { engine, seated, wasm } from './solo.mjs';

test('signed inputs rebuild a match and its settlement replays from genesis byte for byte', () => {
  const c = seated();
  const players = ['a', 'b'].map(seedOf);
  const random = rng(31);
  const events = [];
  let live = c.session();
  for (let n = 0; n < 64; n++) {
    // Move right twice to collect a gem and trigger deterministic respawn.
    const pair = n < 2 ? [4, 0] : [random(5), random(5)];
    for (const [seat, action] of pair.entries()) {
      if (!action) continue;
      const sig = engine.sessionAct(players[seat], live, seat, action);
      live = engine.sessionOffer(live, seat, n, action, sig);
    }
    const { session, tick } = engine.sessionTick(c.hub, live);
    live = session;
    // Keep only tick number, input codes, seat signatures and hub signature.
    // Discard the 32-byte world root immediately before the hub signature.
    events.push({ inputs: tick.slice(0, -96), signature: tick.slice(-64) });
  }

  const fresh = new Engine(new WebAssembly.Module(wasm));
  const opened = audit(fresh, c.genesis, c.certs);
  const [lease] = fresh.lobby(opened.final).leases;
  const start = fresh.sessionNew(opened.final, lease.entity, c.opening, MAP);
  const apply = (state, { inputs, signature }) => {
    const pair = [inputs[4] & 7, inputs[5] & 7];
    const { root } = fresh.sessionView(state, [pair]);
    return fresh.sessionCommit(state, cat(inputs, root, signature));
  };
  assert.throws(() => apply(start, events[1]), e => e instanceof Refused && e.why === 'BadTick');
  const rebuilt = events.reduce(apply, start);
  assert.deepEqual(rebuilt, live);
  const result = fresh.sessionView(rebuilt);
  assert.deepEqual(result.root, engine.sessionView(live).root);
  assert.ok(result.finished && result.pawns[0].gems > 0);
  const settlement = fresh.sessionSettle(rebuilt);
  assert.deepEqual(settlement, engine.sessionSettle(live));
  c.send(settlement);
  c.advance(1);

  const last = parseCertified(c.certs.at(-1));
  assert.deepEqual(last.txs.find(tx => tx.kind === Tx.SETTLE).bytes, settlement);
  const follower = audit(fresh, c.genesis, c.certs);
  assert.deepEqual(follower.final, c.view().final);
  assert.deepEqual(follower.hash, c.view().hash);
  assert.equal(fresh.lobby(follower.final).leases[0].status, SETTLED);
  // A follower can buffer out-of-order certificates, but cannot execute a skipped height.
  const gap = audit(fresh, c.genesis, [c.certs.at(-1)]);
  assert.equal(gap.height, 0);
  assert.throws(() => fresh.blockEvents(gap.final, last.bytes), e => e instanceof Refused && e.why === 'BadBlock');
});
