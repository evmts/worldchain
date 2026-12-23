// Consensus between real processes: crashes, a lost quorum, catch-up and an idle network.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { hex, parseCertified, parseGenesis } from '../web/world.mjs';
import { Journal } from '../host/node.mjs';
import { EPOCH, boot, until } from './harness.mjs';
import * as ref from './ref.mjs';

const pause = (ticks) => new Promise((ok) => setTimeout(ok, ticks * EPOCH));

test('four processes finalize through crashes, stop without a quorum, and agree afterwards', { timeout: 60_000 }, () => boot(7200, async ({ net, up, down, player, view }) => {
  const views = (is = [0, 1, 2, 3]) => Promise.all(is.map(view));
  // One look is not enough: an empty block proposed just before the last one became final can
  // still be on its way. A chain at rest looks the same three ticks later.
  const level = (is) => until('a chain at rest', async () => {
    const before = await views(is);
    await pause(3);
    const after = await views(is), [v] = after;
    return [...before, ...after].every((o) => o.hash === v.hash && o.view === v.view && o.tipHeight === o.height && !o.pool) && after;
  });
  const ann = await player('ann');
  const x = ann.me.x, way = x > 15 ? 3 : 4;
  const walked = (n) => ann.me.x === x + (way === 4 ? n : -n);

  // Nothing to do: no block, no new view.
  await until('the hub to set up', () => ann.final.maps.length);
  const [quiet] = await level();
  await pause(15);
  for (const v of await views()) assert.deepEqual([v.view, v.height], [quiet.view, quiet.height]);

  // One dead validator costs its turns and nothing else.
  await down('validator-3');
  for (let i = 1; i <= 4; i++) { ann.walk(way); await until(`step ${i} without validator 3`, () => walked(i)); }
  // Drain messages already signed by the three live replicas before
  // measuring a quorum loss. A late final certificate is still valid.
  await pause(6);
  const [three] = await level([0, 1, 2]);
  assert.ok(three.view - quiet.view > three.height - quiet.height, 'no view was nullified');

  // Two dead validators stop finality. The other two wait, and sign nothing that contradicts it.
  await down('validator-2');
  ann.walk(way);
  await pause(20);
  const stuck = await views([0, 1]);
  assert.deepEqual(stuck.map((v) => v.height), [three.height, three.height]);
  assert.ok(walked(4));

  // They come back with old files, catch up and finish the pending step.
  await Promise.all([up('validator-2'), up('validator-3')]);
  await until('the pending step', () => walked(5), 25_000);
  const [end] = await level();

  // A follower that starts from genesis reaches the same head.
  const late = await player(null);
  await until('the late follower', () => hex(late.raw.hash) === end.hash);

  // Every journal holds the same chain, and each certificate stands without the engine.
  const { validators } = parseGenesis(net.genesis), chain = ref.h('wc/genesis', net.genesis);
  const journals = [0, 1, 2, 3].map((i) => new Journal(path.join(net.dir, `validator-${i}`, 'journal.bin')));
  journals.forEach((j) => j.close());
  assert.ok(journals.every((j) => j.certs.length === end.height));
  for (let at = 0; at < end.height; at++) {
    const blocks = journals.map((j) => parseCertified(j.certs[at])), [b] = blocks;
    assert.ok(blocks.every((o) => hex(o.bytes) === hex(b.bytes) && o.parentView === b.parentView));
    for (const o of blocks) {
      assert.ok(new Set(o.votes.map((v) => v.voter)).size >= 3);
      for (const v of o.votes) assert.ok(ref.verify(validators[v.voter], ref.voteDigest(chain, o.kind, o.epoch, o.parentView, ref.blockHash(o)), v.sig));
    }
  }
}));
