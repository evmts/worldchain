import test from 'node:test';
import assert from 'node:assert/strict';
import { Refused, Tx, b64, hex, publishBody } from '../web/world.mjs';
import { Arcade, copyText, parseShare, shareUrl, verifySharedMap } from '../web/catalog.mjs';
import { templates } from '../web/studio.mjs';
import { engine, solo } from './solo.mjs';
import { MAP } from './ref.mjs';

const CHAIN = 'a'.repeat(64);
const DIGEST = 'b'.repeat(64);

test('shareUrl formats canonical links and rejects invalid origins, chains, map IDs and digests', () => {
  const link = shareUrl({ origin: 'https://devnet.worldchain.example:8443/ignored', chain: CHAIN, map: 4, digest: DIGEST });
  assert.equal(link, `https://devnet.worldchain.example:8443/#chain=${CHAIN}&map=4&digest=${DIGEST}`);
  assert.deepEqual(parseShare(new URL(link).hash), { chain: CHAIN, map: 4, digest: DIGEST, sync: false });

  const local = shareUrl({
    origin: 'http://127.0.0.1:7100',
    chain: Uint8Array.from({ length: 32 }, (_, i) => i),
    map: 12,
    digest: Uint8Array.from({ length: 32 }, (_, i) => 255 - i),
    sync: true,
  });
  const parsed = parseShare(new URL(local).hash);
  assert.equal(parsed.map, 12);
  assert.equal(parsed.sync, true);
  assert.equal(parsed.chain, hex(Uint8Array.from({ length: 32 }, (_, i) => i)));
  assert.equal(parsed.digest, hex(Uint8Array.from({ length: 32 }, (_, i) => 255 - i)));

  for (const bad of [
    { origin: 'http://devnet.worldchain.example', chain: CHAIN, map: 1, digest: DIGEST },
    { origin: 'https://user:pass@devnet.worldchain.example', chain: CHAIN, map: 1, digest: DIGEST },
    { origin: 'javascript:alert(1)', chain: CHAIN, map: 1, digest: DIGEST },
    { origin: 'https://hub.example', chain: 'A'.repeat(64), map: 1, digest: DIGEST },
    { origin: 'https://hub.example', chain: CHAIN.slice(1), map: 1, digest: DIGEST },
    { origin: 'https://hub.example', chain: CHAIN, map: 0, digest: DIGEST },
    { origin: 'https://hub.example', chain: CHAIN, map: -1, digest: DIGEST },
    { origin: 'https://hub.example', chain: CHAIN, map: 1.5, digest: DIGEST },
    { origin: 'https://hub.example', chain: CHAIN, map: 0x1_0000_0000, digest: DIGEST },
    { origin: 'https://hub.example', chain: CHAIN, map: 1, digest: 'not-hex' },
  ]) {
    assert.throws(() => shareUrl(bad), RangeError);
  }
});

test('parseShare leaves non-share fragments alone and rejects incomplete or malformed share links', () => {
  assert.equal(parseShare(''), null);
  assert.equal(parseShare(`#chain=${CHAIN}`), null);
  assert.equal(parseShare(`#chain=${CHAIN}&sync=checkpoint`), null);
  assert.equal(parseShare('#auto=ann'), null);
  assert.equal(parseShare(`#chain=${CHAIN}&game=${encodeURIComponent(b64(MAP))}`), null);

  for (const bad of [
    `#map=4&digest=${DIGEST}`,
    `#chain=${CHAIN}&map=4`,
    `#chain=${CHAIN}&digest=${DIGEST}`,
    `#chain=${CHAIN}&map=0&digest=${DIGEST}`,
    `#chain=${CHAIN}&map=04&digest=${DIGEST}`,
    `#chain=${CHAIN}&map=4294967296&digest=${DIGEST}`,
    `#chain=${CHAIN}&map=4&digest=${'B'.repeat(64)}`,
    `#chain=${'A'.repeat(64)}&map=4&digest=${DIGEST}`,
  ]) {
    assert.throws(() => parseShare(bad), /Invalid game link/);
  }
});

test('verifySharedMap waits until finality, verifies on-chain row and content bytes, and opens without queueing', () => {
  const c = solo();
  const cart = templates(engine)[0];
  const classicDigest = hex(engine.contentDigest(MAP));
  const cartDigest = hex(engine.contentDigest(cart));
  const chainHex = hex(c.chain);

  // Before publication finalizes, the share link stays pending.
  const preShare = parseShare(new URL(shareUrl({ origin: 'https://hub.example', chain: chainHex, map: 2, digest: classicDigest })).hash);
  assert.deepEqual(verifySharedMap(engine, engine.lobby(c.view().final), preShare), { status: 'pending' });

  // Publish both classic map and a studio cartridge onto the real Blood chain.
  c.send(c.tx('hub', Tx.PUBLISH, 1, publishBody(engine, 0, MAP)));
  c.send(c.tx('hub', Tx.PUBLISH, 2, publishBody(engine, 0, cart)));
  c.advance(4);

  const lobby = engine.lobby(c.view().final);
  const classicEntry = lobby.maps.find((m) => hex(m.row.slice(8)) === classicDigest);
  const cartEntry = lobby.maps.find((m) => hex(m.row.slice(8)) === cartDigest);
  assert.ok(classicEntry && cartEntry && classicEntry.entity !== cartEntry.entity);

  const link = shareUrl({ origin: 'https://hub.example', chain: chainHex, map: cartEntry.entity, digest: cartDigest });
  const share = parseShare(new URL(link).hash);

  // Chain row verified before content bytes arrive.
  const matched = verifySharedMap(engine, lobby, share);
  assert.equal(matched.status, 'matched');
  assert.equal(matched.entity, cartEntry.entity);
  assert.equal(matched.digest, cartDigest);

  // Content bytes verified via Blood engine.checkContent + digest pin.
  const verified = verifySharedMap(engine, lobby, share, cart);
  assert.equal(verified.status, 'verified');
  assert.equal(verified.entity, cartEntry.entity);

  // Wrong digest in link fails immediately on chain state (even before bytes arrive).
  assert.throws(
    () => verifySharedMap(engine, lobby, { ...share, digest: classicDigest }),
    /Shared game digest does not match chain/,
  );

  // Swapping in another valid game's bytes or corrupting a byte fails content verification.
  assert.throws(() => verifySharedMap(engine, lobby, share, MAP), Refused);
  const tampered = cart.slice();
  tampered[tampered.length - 1] ^= 1;
  assert.throws(() => verifySharedMap(engine, lobby, share, tampered), Refused);

  // Opening the verified game selects it in Arcade without queueing or signing, and survives a Wallet detour.
  const app = new Arcade(engine);
  app.dispatch(10, verified.entity);
  assert.equal(app.page, 4);
  assert.equal(app.game, verified.entity);
  assert.equal(app.flags, 0);
  app.dispatch(3);
  assert.equal(app.page, 3);
  app.dispatch(10, verified.entity);
  assert.equal(app.page, 4);
  assert.equal(app.game, verified.entity);
  assert.equal(app.flags, 0);
});

test('copyText uses Clipboard API, falls back to readonly selection copy for mobile, or signals manual copy', async () => {
  const sample = `https://hub.example/#chain=${CHAIN}&map=2&digest=${DIGEST}`;

  // 1. Primary async Clipboard API.
  let written = '';
  assert.equal(await copyText(sample, {
    clipboard: { async writeText(t) { written = t; } },
    doc: null,
  }), 'copied');
  assert.equal(written, sample);

  // 2. Clipboard unavailable/rejected -> readonly textarea + setSelectionRange + execCommand('copy') + cleanup.
  let appended = null, removed = false, selectedRange = null, focused = false;
  const fakeDoc = {
    body: { append(el) { appended = el; } },
    createElement(tag) {
      assert.equal(tag, 'textarea');
      return {
        value: '', readOnly: false, style: {},
        setAttribute() {},
        focus(opts) { focused = !!opts?.preventScroll; },
        select() {},
        setSelectionRange(a, b) { selectedRange = [a, b]; },
        remove() { removed = true; },
      };
    },
    execCommand(cmd) { return cmd === 'copy'; },
  };
  assert.equal(await copyText(sample, {
    clipboard: { async writeText() { throw Error('denied'); } },
    doc: fakeDoc,
  }), 'copied');
  assert.ok(appended && appended.readOnly && appended.style.fontSize === '16px');
  assert.deepEqual(selectedRange, [0, sample.length]);
  assert.equal(focused, true);
  assert.equal(removed, true);

  // 3. Both clipboard and execCommand unavailable/denied -> returns 'manual' so UI shows #share-url.
  removed = false;
  assert.equal(await copyText(sample, {
    clipboard: undefined,
    doc: { ...fakeDoc, execCommand: () => false },
  }), 'manual');
  assert.equal(removed, true);
  assert.equal(await copyText(sample, { clipboard: undefined, doc: undefined }), 'manual');
});

test('a game link cannot select demo autoplay, import code or use conflicting pins', () => {
  const valid = '#chain='+'1'.repeat(64)+'&map=1&digest='+'2'.repeat(64);
  for (const extra of ['auto=alice','game=abc','chain=abc','map=1','digest=abc','sync=checkpoint&sync=other']) {
    assert.throws(() => parseShare(valid + '&' + extra), /Invalid game link/);
  }
});
