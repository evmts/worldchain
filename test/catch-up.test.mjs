// How much work a page of missed blocks costs, counted in refreshes instead of milliseconds.
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { once } from 'node:events';
import { body } from '../host/http.mjs';
import { Client, MemoryStore } from '../web/client.mjs';
import { Runtime } from '../web/runtime.mjs';
import { Msg, Reader, Refused, Tx, frames, hex, u8 } from '../web/world.mjs';
import { MAP, seedOf } from './ref.mjs';
import { engine, playOut, seated } from './solo.mjs';
import { until } from './harness.mjs';

/** A peer that answers each status with the page `pageOf(height)` and nothing else. */
async function peer(t, pageOf) {
  const server = http.createServer(async (req, res) => {
    const msg = await body(req);
    if (req.url !== '/msg' || msg[0] !== Msg.STATUS) return res.writeHead(404).end();
    res.end(frames(pageOf(new Reader(msg.subarray(2)).u32())));
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return 'http://127.0.0.1:' + server.address().port;
}

class Counted extends Client {
  refreshes = 0;
  inspected = [];
  refresh() { this.refreshes++; super.refresh(); }
  inspect(cert) { this.inspected.push(cert); super.inspect(cert); }
}

/** A game that opens, settles and is followed by a walk in each of 40 more blocks. */
function played() {
  const c = seated();
  c.send(engine.sessionSettle(playOut(c.session(), i => [i < 2 ? 4 : 0, 0])));
  c.advance(1);
  for (let i = 0; i < 40; i++) {
    c.send(c.tx('b', Tx.WALK, 1 + i, u8(i % 2 ? 3 : 4)));
    c.advance(1);
  }
  return c;
}

async function follow(t, c, who, store) {
  const client = new Counted({ engine, genesis: c.genesis, seed: seedOf(who), store, validators: [],
    hub: await peer(t, height => c.certs.slice(height)) });
  t.after(() => client.stop());
  await client.start();
  const { height, hash, final } = c.view();
  await until('the last block', () => client.height === height);
  assert.deepEqual([client.raw.hash, client.raw.final], [hash, final]);
  assert.deepEqual(client.inspected, c.certs);
  assert.deepEqual(await store.get('node'), client.node.state);
  return client;
}

test('an idle client refreshes once per pause of a catch-up page and still sees every block', async t => {
  const c = played(), blocks = c.certs.length;
  const client = await follow(t, c, 'visitor', new MemoryStore());
  // Once at the start, then before each eighth block and after the last one.
  assert.equal(client.refreshes, 1 + Math.floor(blocks / 8) + 1, blocks + ' blocks');
});

test('a client with a signed opening refreshes at every block, so a whole game inside one page is not missed', async t => {
  const c = played(), store = new MemoryStore();
  await store.put('offers', [{ id: hex(engine.openId(c.opening)), opening: c.opening, map: MAP, seat: 0 }]);
  const client = await follow(t, c, 'a', store);
  assert.equal(client.last.outcome, 'settled');
  assert.equal(client.me.points, 1);
});

test('a refused or invalid frame does not hide the blocks before it', async t => {
  const block = n => Uint8Array.of(Msg.CERTIFIED, n), late = Uint8Array.of(Msg.VOTE), forged = Uint8Array.of(Msg.TX);
  for (const [coalesce, page, reports] of [
    [() => true, [...Array(9).keys().map(block), late], [[0, 1, 2, 3, 4, 5, 6], [7, 8]]],
    [() => true, [block(0), block(1), forged, block(2)], [[0, 1]]],
    [undefined, [block(0), late, block(1)], [[0], [1]]], // A hub relays each block as it comes.
  ]) {
    const seen = [], none = { broadcast: [], reply: [], notarized: [], finals: [], finalized: 0 };
    const node = {
      view: () => ({ height: 0 }),
      handle(now, msg) {
        if (!msg) return { ...none, broadcast: [Uint8Array.of(Msg.STATUS, 0, 0, 0, 0, 0)] };
        if (msg[0] !== Msg.CERTIFIED) throw new Refused('BadSignature');
        return { ...none, finals: [msg], finalized: msg[1] + 1 };
      },
    };
    const runtime = new Runtime({ node, epochMs: 2000, follower: true, coalesce, peers: [await peer(t, () => page)],
      onChange: out => seen.push(out) });
    runtime.receive(undefined);
    await until('the page', () => runtime.turn === 1 && !runtime.probing);
    assert.deepEqual(seen.map(out => out.finals.map(b => b[1])), reports);
    assert.deepEqual(seen.map(out => out.finalized), reports.map(r => r.at(-1) + 1));
  }
});
