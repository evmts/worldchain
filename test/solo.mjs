import fs from 'node:fs';
import * as crypto from 'node:crypto';
import { Engine, Tx, cat, makeGenesis, name16, publishBody, txMessage, u32 } from '../web/world.mjs';
import * as ref from './ref.mjs';

export const wasm = fs.readFileSync(new URL('../world.wasm', import.meta.url));
export const engine = new Engine(new WebAssembly.Module(wasm));
export const artifact = new Uint8Array(crypto.createHash('sha256').update(wasm).digest());

/** One validator is its own quorum: a block finalizes in the step that proposes it, one per tick. */
export function solo() {
  const seed = ref.seedOf('v0');
  const hub = ref.seedOf('hub');
  const genesis = makeGenesis({
    name: 'solo', artifact, registry: ref.h('wc/registry', engine.call(1)), epochMs: 500,
    validators: [ref.publicKey(seed)], grants: [{ key: ref.publicKey(hub), name: 'hub', credits: 1000 }],
  });
  const chain = ref.h('wc/genesis', genesis);
  let node = engine.nodeNew(genesis, 0);
  let now = 0;
  const certs = [];
  const step = (msg) => {
    const r = engine.nodeStep(node, now, msg, seed);
    node = r.node;
    for (const a of r.actions) if (a.kind === 'final') certs.push(a.cert);
    return r.actions;
  };
  return {
    genesis, chain, certs, hub,
    send: (tx) => step(txMessage(tx)),
    advance: (n) => { while (n--) { now++; step(); } },
    view: () => engine.nodeView(node),
    tx: (who, kind, nonce, body) => engine.signTx(ref.seedOf(who), chain, kind, nonce, body),
  };
}

/** A solo chain with a bonded hub (entity 1), ann (2) and bob (3), a map (4) and a live lease (5). */
export function seated() { return seatGame(ref.MAP); }

export function seatGame(map) {
  const c = solo();
  c.send(c.tx('hub', Tx.BOND, 1, u32(500)));
  c.send(c.tx('a', Tx.JOIN, 0, name16('ann')));
  c.send(c.tx('b', Tx.JOIN, 0, name16('bob')));
  c.send(c.tx('hub', Tx.PUBLISH, 2, publishBody(engine, 0, map)));
  c.advance(4);
  const w = c.view().final;
  const opening = engine.pair(c.chain, w, 1, 4, [2, 3]);
  const sigs = ['a', 'b', 'hub'].map((n) => engine.openSign(ref.seedOf(n), c.chain, w, opening, map));
  c.send(engine.witnessTx(Tx.OPEN, cat(opening, ...sigs)));
  c.advance(4);
  const session = () => engine.sessionNew(c.view().final, 5, opening, map);
  return Object.assign(c, { opening, session, lobby: () => engine.lobby(c.view().final) });
}

/** Plays a session to the end. `actions(tick)` gives both seats' actions. */
export function playOut(session, actions, ticks = 64) {
  for (let i = 0; i < ticks; i++) {
    actions(i).forEach((a, seat) => { if (a) session = engine.sessionOffer(session, seat, i, a, engine.sessionAct(ref.seedOf('ab'[seat]), session, seat, a)); });
    session = engine.sessionTick(ref.seedOf('hub'), session).session;
  }
  return session;
}
