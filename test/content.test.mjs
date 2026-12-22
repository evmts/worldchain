// Committed content: the chain holds a hash, and the hub's disk holds the bytes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Tx, hex, name16, publishBody } from '../web/world.mjs';
import { Client } from '../web/client.mjs';
import { serve } from '../host/http.mjs';
import { Hub } from '../host/hub.mjs';
import * as ref from './ref.mjs';
import { engine, solo } from './solo.mjs';

let port = 7494, base;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-content-'));
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

async function serving(c, dir, f) {
  const wasm = new Uint8Array();
  base = `http://127.0.0.1:${++port}`; // A new port, because fetch reuses sockets to the old one.
  const hub = new Hub({ engine, genesis: c.genesis, seed: c.hub, dir, peers: [], map: ref.MAP });
  const server = await serve({ port, runtime: hub.runtime, genesis: c.genesis, wasm, routes: (...a) => hub.route(...a) });
  try { await f(hub); } finally {
    server.close(); server.closeAllConnections();
    hub.node.journal.close(); // No clean stop.
  }
}

const put = (bytes) => fetch(`${base}/content`, { method: 'PUT', body: bytes });
const get = async (id) => { const r = await fetch(`${base}/content/${id}`); return r.ok ? new Uint8Array(await r.arrayBuffer()) : r.status; };

test('content survives the hub, is served only if it matches its hash, and cannot fill the disk', async () => {
  const c = solo(), dir = path.join(scratch, 'hub');
  const face = ref.seedOf('face'), id = hex(ref.h('wc/bytes', face));
  c.send(c.tx('a', Tx.JOIN, 0, name16('ann')));
  c.send(c.tx('a', Tx.PUBLISH, 1, publishBody(engine, 1, face)));
  c.advance(4);

  await serving(c, dir, async () => {
    const res = await put(face);
    assert.deepEqual(await res.json(), { id });
    assert.deepEqual(await get(id), face);
  });

  const file = path.join(dir, 'content', id);
  await serving(c, dir, async (hub) => {
    assert.deepEqual(await get(id), face, 'lost with the process');
    assert.deepEqual(await get(hex(ref.h('wc/bytes', ref.MAP))), ref.MAP);

    // Damage reads as absence, and the publisher can repair it.
    fs.writeFileSync(file, new Uint8Array(32));
    assert.equal(await get(id), 404);
    await put(face);
    assert.deepEqual(await get(id), face);
    for (const name of ['', '..%2fchain%2fnode.bin', 'node.bin', `${id}.tmp`]) assert.equal(await get(name), 404, name);

    // Bytes that a chain row names stay. Of the rest, only the newest 64 do.
    c.send(c.tx('a', Tx.WALK, 2, Uint8Array.of(4)));
    c.advance(4);
    c.certs.forEach((cert) => hub.runtime.receive(cert));
    assert.equal(hub.lobby().players[1].avatar.length, 40);
    const junk = Array.from({ length: 70 }, (_, i) => ref.seedOf(`junk ${i}`));
    for (const j of junk) assert.equal((await put(j)).status, 200);
    assert.deepEqual(await get(id), face);
    assert.deepEqual(await get(hex(ref.h('wc/bytes', ref.MAP))), ref.MAP);
    assert.deepEqual(await get(hex(ref.h('wc/bytes', junk.at(-1)))), junk.at(-1));
    assert.equal(await get(hex(ref.h('wc/bytes', junk[0]))), 404);
    assert.ok(fs.readdirSync(path.join(dir, 'content')).length <= 66);

    // Bytes the chain would refuse are refused here, and the client does not commit to them.
    const large = new Uint8Array(65537);
    assert.equal((await put(large)).status, 413);
    const sent = [];
    const client = Object.assign(new Client({ engine, genesis: c.genesis, seed: ref.seedOf('a'), hub: base, validators: [] }), { send: (...x) => sent.push(x) });
    await assert.rejects(client.setAvatar(large), /413/);
    assert.deepEqual(sent, []);
    await client.setAvatar(ref.seedOf('other face'));
    assert.equal(sent.length, 1);
  });
});
