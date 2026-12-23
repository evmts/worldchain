// Access keys and the passkey wallet. Digests, ciphertext and roots are recomputed here with
// node:crypto from the layouts in docs/wallet.md. The authenticator is simulated; the browser
// test uses Chromium's.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import * as crypto from 'node:crypto';
import { DELEGATED, Reader, Refused, SETTLED, Scope, Tx, cat, hex, name16, parseCertified, publishBody, same, u8, u32 } from '../web/world.mjs';
import { LIMITS, SeedSigner, Wallet, WalletError, passkeySupport, passkeys } from '../web/wallet.mjs';
import { walletSigner } from '../web/rooms.mjs';
import { Hub } from '../host/hub.mjs';
import { serve } from '../host/http.mjs';
import * as ref from './ref.mjs';
import { engine, seated, solo } from './solo.mjs';

const why = (w) => (e) => (e instanceof Refused || e instanceof WalletError) && (e.why === w || assert.fail(`refused with ${e.why}, not ${w}`));
const EPOCH = 500;
const DAY = 86_400_000;

/** `navigator.credentials` with one authenticator behind it. Counts prompts. */
class Authenticator {
  constructor(options) { Object.assign(this, { prompts: 0, secrets: new Map(), flags: 0b101, prf: true, early: false, ...options }); }
  result(id, salt, creating) {
    const data = new Uint8Array(37);
    data[32] = this.flags;
    const first = crypto.createHmac('sha256', this.secrets.get(hex(id))).update(crypto.createHash('sha256').update('WebAuthn PRF\0').update(salt).digest()).digest();
    const results = this.prf && (!creating || this.early) ? { results: { first: Uint8Array.from(first).buffer } } : {};
    return { rawId: id.slice().buffer, response: { authenticatorData: data.buffer, getAuthenticatorData: () => data.buffer }, getClientExtensionResults: () => ({ prf: { ...(creating && { enabled: this.prf }), ...results } }) };
  }
  ask({ challenge }, verification) {
    this.prompts++;
    assert.equal(verification, 'required');
    assert.ok(challenge.length >= 16);
    if (this.cancel) throw Object.assign(new Error('no'), { name: 'NotAllowedError' });
  }
  async create({ publicKey: p }) {
    this.ask(p, p.authenticatorSelection.userVerification);
    const id = new Uint8Array(crypto.randomBytes(20));
    this.secrets.set(hex(id), crypto.randomBytes(32));
    return this.result(id, p.extensions.prf.eval.first, true);
  }
  async get({ publicKey: p }) {
    this.ask(p, p.userVerification);
    return this.result(p.allowCredentials[0].id, p.extensions.prf.eval.first, false);
  }
}

/** Copies values in and out, as IndexedDB does. */
class Store {
  constructor() { this.map = new Map(); }
  async get(k) { return structuredClone(this.map.get(k)); }
  async put(k, v) { this.map.set(k, structuredClone(v)); }
  async drop(k) { this.map.delete(k); }
  async once(k, v) { if (!this.map.has(k)) await this.put(k, v); return this.get(k); }
}

function setup(c = solo(), options) {
  const auth = new Authenticator(options), store = new Store(), clock = { at: 1e12 };
  const open = () => new Wallet({ engine, chain: c.chain, epochMs: EPOCH, store, authenticator: passkeys(auth), now: () => clock.at }).load();
  const world = () => c.view().predicted;
  const submit = (tx) => c.send(tx);
  const send = (wallet, kind, body) => wallet.send(kind, body, { chain: c.chain, world, submit });
  const run = async (promise) => { const out = await promise; out.txs.forEach(submit); return out; };
  return { c, auth, store, clock, open, world, send, run };
}

async function joined(c, options, limits) {
  const s = setup(c, options);
  const wallet = await s.open();
  await s.run(wallet.create({ name: 'ann', world: s.world(), limits }));
  s.c.advance(4);
  return { ...s, wallet };
}

const lobby = (c) => engine.lobby(c.view().final);

/** Bob walks in the lobby. An idle chain makes no blocks, and a follower needs a later block to finalize one. */
function bob(c) {
  let nonce = 1;
  c.send(c.tx('b', Tx.JOIN, 0, name16('bob')));
  return (blocks) => { while (blocks--) { c.send(c.tx('b', Tx.WALK, nonce, u8(nonce++ % 2 ? 4 : 3))); c.advance(1); } c.advance(4); };
}

/** Access-key messages, written from the documented layout. */
const enrollDigest = (chain, root, key) => ref.h('wc/enroll', chain, root, key);
const accessDigest = (chain, root, serial, kind, key, nonce, body) => ref.h('wc/access', chain, root, u32(serial), u8(kind), key, u32(nonce), body);
const openDigest = (id, serial) => ref.h('wc/open-access', id, u32(serial));
const blob = (b) => cat(u32(b.length), b);
const rawTx = (tag, key, nonce, body, sig) => cat(u8(tag), key, u32(nonce), blob(body), sig);

test('an independent signer builds every access-key transaction from the documented bytes', () => {
  const c = solo();
  const [root, k, hub] = ['a', 'k', 'hub'].map(ref.seedOf), [rootKey, key] = [root, k].map(ref.publicKey);
  const asRoot = (kind, nonce, body) => rawTx(kind, rootKey, nonce, body, ref.sign(root, ref.h('wc/tx', c.chain, u8(kind), rootKey, u32(nonce), body)));
  const asKey = (serial, kind, nonce, body) => rawTx(kind | 128, key, nonce, body, ref.sign(k, accessDigest(c.chain, rootKey, serial, kind, key, nonce, body)));
  c.send(asRoot(1, 0, name16('ann')));
  c.send(asRoot(16, 1, cat(key, u32(31), u32(100), u32(7), u32(9), ref.sign(k, enrollDigest(c.chain, rootKey, key)))));
  c.send(asKey(1, 2, 0, u8(4)));
  c.send(asKey(1, 3, 1, publishBody(engine, 1, ref.seedOf('face'))));
  c.advance(4);
  assert.deepEqual(lobby(c).grants, [{ key, account: 2, serial: 1, scopes: 31, expires: 100, nonce: 2, credits: 7, actions: 7 }]);
  // The module plans exactly these digests.
  const world = c.view().final;
  assert.deepEqual(engine.accessPlan(c.chain, world, key, 2, u8(3)), { nonce: 2, digest: accessDigest(c.chain, rootKey, 1, 2, key, 2, u8(3)) });
  assert.deepEqual(engine.enrollDigest(c.chain, rootKey, key), enrollDigest(c.chain, rootKey, key));
  assert.deepEqual(engine.rootPlan(c.chain, world, rootKey, [{ kind: 17, body: u32(0) }]), [{ nonce: 2, digest: ref.h('wc/tx', c.chain, u8(17), rootKey, u32(2), u32(0)) }]);

  // An opening signed by the access key, played and settled after the root revokes it.
  c.send(c.tx('b', Tx.JOIN, 0, name16('bob')));
  c.send(c.tx('hub', Tx.BOND, 1, u32(500)));
  c.send(c.tx('hub', Tx.PUBLISH, 2, publishBody(engine, 0, ref.MAP)));
  c.advance(4);
  const l = lobby(c), at = (n) => l.players.find((p) => p.name === n).entity;
  const open = ref.opening({ chain: c.chain, hub: 1, seats: [at('ann'), at('bob')], map: l.maps[0].entity, validUntil: l.height + 9 });
  const id = ref.h('wc/open', open);
  const sigs = [ref.sign(k, openDigest(id, 1)), ref.sign(ref.seedOf('b'), id), ref.sign(hub, id)];
  assert.deepEqual(engine.openPlan(c.chain, c.view().final, open, ref.MAP, key), { seat: 0, serial: 1, digest: openDigest(id, 1) });
  c.send(rawTx(5 | 128, new Uint8Array(32), 0, cat(open, u32(1), u32(0), ...sigs), new Uint8Array(64)));
  c.send(asRoot(17, 2, u32(1)));
  c.advance(4);
  assert.deepEqual(lobby(c).grants, []);
  const lease = lobby(c).leases[0];
  let s = engine.sessionNew(c.view().final, lease.entity, open, ref.MAP);
  assert.throws(() => engine.actPlan(s, rootKey, 0, 4), why('NotMine'));
  assert.deepEqual(engine.actPlan(s, key, 0, 4), ref.inputDigest(id, 0, id, 4));
  for (let i = 0; i < 64; i++) {
    if (i < 2) s = engine.sessionOffer(s, 0, i, 4, ref.sign(k, engine.actPlan(s, key, 0, 4)));
    s = engine.sessionTick(hub, s).session;
  }
  c.send(engine.sessionSettle(s));
  c.advance(4);
  assert.equal(lobby(c).leases[0].status, SETTLED);

  // Every block's state and event roots, recomputed from bytes, and the systems that wrote it.
  let parent = engine.nodeView(engine.nodeNew(c.genesis)).final;
  const wrote = new Set();
  for (const cert of c.certs) {
    const b = parseCertified(cert), events = engine.blockEvents(parent, b.bytes);
    const next = replay(parent, events);
    assert.deepEqual(ref.roots(next).state, b.state);
    for (const e of events) if (e.type === 18) wrote.add(ref.SYS_BY_ID.get(e.system).name);
    parent = next;
  }
  assert.deepEqual(parent, c.view().final);
  assert.deepEqual([...wrote].sort(), ['access', 'grant']);
});

function replay(bytes, events) {
  const w = ref.decodeWorldIndependent(bytes);
  for (const e of events) {
    if (e.type) { if (e.data) w.tables.get(e.type).set(e.entity, e.data); else w.tables.get(e.type).delete(e.entity); }
    else if (e.data) { w.live.push(e.entity); w.next = e.entity + 1; } else w.live = w.live.filter((x) => x !== e.entity);
  }
  const rows = (id) => [...w.tables.get(id)].sort(([a], [b]) => a - b).map(([e, d]) => cat(u32(e), d));
  const many = (xs) => cat(u32(xs.length), ...xs);
  return cat(u32(w.next), many(w.live.map(u32)), ...[...w.tables.keys()].map((id) => cat(ref.u16(id), many(rows(id)))));
}

test('every truncation and bit flip of an access-key transaction is refused', async () => {
  const c = seated();
  const root = ref.seedOf('a'), k = ref.seedOf('k'), rootKey = ref.publicKey(root), key = ref.publicKey(k);
  const grant = c.tx('a', Tx.AUTHORIZE, 1, engine.authorizeBody(c.view().predicted, key, { scopes: 31, blocks: 90, credits: 0, actions: 9 }, ref.sign(k, enrollDigest(c.chain, rootKey, key))));
  const sweep = (label, tx) => {
    for (let n = 0; n < tx.length; n++) assert.throws(() => c.send(tx.subarray(0, n)), (e) => e instanceof Refused && e.why !== 'Trap', `${label} cut at ${n}`);
    for (let i = 0; i < tx.length; i++) {
      const bad = tx.slice();
      bad[i] ^= 1 << (i % 8);
      assert.throws(() => c.send(bad), (e) => e instanceof Refused && e.why !== 'Trap', `${label} flipped at ${i}`);
    }
    c.send(tx);
  };
  sweep('authorize', grant);
  c.advance(4);
  const p = engine.accessPlan(c.chain, c.view().final, key, Tx.WALK, u8(4));
  sweep('walk', engine.sealTx(Tx.WALK | DELEGATED, key, p.nonce, u8(4), ref.sign(k, p.digest)));
  sweep('revoke', c.tx('a', Tx.REVOKE, 2, u32(1)));
});

test('scope names match the chain', () => {
  const source = fs.readFileSync(new URL('../src/wallet.blood', import.meta.url), 'utf8');
  for (const [name, bit] of Object.entries(Scope)) assert.equal(bit, Number(source.match(new RegExp(`CAN_${name}: u32 = (\\d+)`))[1]));
});

test('a passkey makes an account whose access key walks in its own lane', async () => {
  const { c, auth, wallet, send } = await joined();
  assert.equal(auth.prompts, 2); // This authenticator gives no secret while creating.
  assert.equal(wallet.status, 'open');
  const [me] = lobby(c).players.filter((p) => same(p.key, wallet.key));
  assert.deepEqual([me.name, me.nonce], ['ann', 2]);
  const [g] = wallet.grants(lobby(c));
  assert.deepEqual([g.current, g.scopes, g.credits, g.actions], [true, LIMITS.scopes, 0, 1000]);
  // Four steps at once. Each waits for the one before it, so no nonce repeats.
  await Promise.all([4, 2, 3, 1].map((d) => send(wallet, Tx.WALK, u8(d))));
  c.advance(4);
  assert.equal(wallet.grants(lobby(c))[0].nonce, 4);
  assert.equal(lobby(c).players.find((p) => same(p.key, wallet.key)).nonce, 2);
  assert.equal(auth.prompts, 2);
  // One refused step does not block the next.
  await assert.rejects(send(wallet, Tx.WALK, u8(9)), why('OutOfBounds'));
  await send(wallet, Tx.WALK, u8(4));

  const quick = await joined(solo(), { early: true });
  assert.equal(quick.auth.prompts, 1);
});

test('the store holds ciphertext and a key that cannot be exported', async () => {
  const { auth, store, wallet, c } = await joined();
  const { subtle } = globalThis.crypto;
  const access = store.map.get('access');
  assert.equal(access.secret.extractable, false);
  await assert.rejects(subtle.exportKey('pkcs8', access.secret));
  // Open the record as docs/wallet.md describes, without the wallet's code.
  const w = store.map.get('wallet');
  const prf = crypto.createHmac('sha256', auth.secrets.get(hex(w.credential))).update(crypto.createHash('sha256').update('WebAuthn PRF\0').update(w.salt).digest()).digest();
  const aes = Buffer.from(crypto.hkdfSync('sha256', prf, w.salt, cat(new TextEncoder().encode('worldchain root key 1\0'), c.chain), 32));
  const d = crypto.createDecipheriv('aes-256-gcm', aes, w.iv).setAAD(cat(c.chain, w.key, w.credential)).setAuthTag(w.sealed.slice(-16));
  const pkcs8 = Buffer.concat([d.update(w.sealed.slice(0, -16)), d.final()]);
  const seed = new Uint8Array(pkcs8.subarray(-32));
  assert.deepEqual(ref.publicKey(seed), wallet.key);
  const stored = [...store.map.values()].flatMap((v) => Object.values(v)).filter((v) => v instanceof Uint8Array);
  for (const secret of [seed, prf, aes]) assert.ok(stored.every((v) => Buffer.from(v).indexOf(Buffer.from(secret)) < 0));
});

test('root actions need the right passkey and a verified user every time', async () => {
  const { c, auth, store, wallet, run, world, open } = await joined();
  const steps = [{ kind: Tx.WALK, body: u8(4) }];
  const before = auth.prompts;
  await run(wallet.approve({ world: world(), steps }));
  await run(wallet.approve({ world: world(), steps }));
  assert.equal(auth.prompts, before + 2);

  auth.cancel = true;
  await assert.rejects(wallet.approve({ world: world(), steps }), why('Cancelled'));
  auth.cancel = false;
  auth.flags = 0b001; // Present, but not verified.
  await assert.rejects(wallet.approve({ world: world(), steps }), why('NotVerified'));
  auth.flags = 0b101;
  const id = hex(store.map.get('wallet').credential), secret = auth.secrets.get(id);
  auth.secrets.set(id, crypto.randomBytes(32));
  await assert.rejects(wallet.approve({ world: world(), steps }), why('WrongPasskey'));
  auth.secrets.set(id, secret);
  // The ciphertext is bound to the account it was made for.
  const good = store.map.get('wallet');
  for (const field of ['key', 'sealed', 'iv']) {
    const bad = structuredClone(good);
    bad[field][0] ^= 1;
    store.map.set('wallet', bad);
    await assert.rejects((await open()).approve({ world: world(), steps }), why('WrongPasskey'), field);
  }
  store.map.set('wallet', good);
  const elsewhere = new Wallet({ engine, chain: ref.seedOf('other'), epochMs: EPOCH, store });
  await assert.rejects(elsewhere.load(), why('WrongChain'));
  c.advance(4);
});

test('a failed setup leaves no wallet, and a second one cannot replace the first', async () => {
  for (const [options, reason] of [[{ prf: false }, 'NoPrf'], [{ flags: 0b001 }, 'NotVerified'], [{ cancel: true }, 'Cancelled']]) {
    const { store, open, world } = setup(solo(), options);
    await assert.rejects((await open()).create({ name: 'ann', world: world() }), why(reason));
    assert.equal(store.map.size, 0);
  }
  const { open, world, auth } = setup();
  await assert.rejects((await open()).create({ name: 'a name that is too long', world: world() }), RangeError);
  assert.equal(auth.prompts, 0);
  // Two tabs create at once. One wins, and the other learns before it returns a join.
  const tabs = await Promise.allSettled([(await open()).create({ name: 'ann', world: world() }), (await open()).create({ name: 'ann', world: world() })]);
  assert.deepEqual(tabs.map((t) => t.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(tabs.find((t) => t.status === 'rejected').reason.why, 'Exists');
  assert.deepEqual((await open()).key, tabs.find((t) => t.status === 'fulfilled').value.key);
});

test('limits bind the access key, and the root is not bound by them', async () => {
  const { c, wallet, send, run, world, clock } = await joined(solo(), {}, { scopes: Scope.WALK, actions: 2, minutes: 1 });
  const map = publishBody(engine, 0, ref.MAP);
  await assert.rejects(send(wallet, Tx.PUBLISH, map), why('Forbidden'));
  await assert.rejects(send(wallet, Tx.AUTHORIZE, new Uint8Array(112)), why('Forbidden'));
  await assert.rejects(send(wallet, Tx.REVOKE, u32(0)), why('Forbidden'));
  await send(wallet, Tx.WALK, u8(4));
  await send(wallet, Tx.WALK, u8(3));
  await assert.rejects(send(wallet, Tx.WALK, u8(4)), why('OverLimit'));
  await run(wallet.approve({ world: world(), steps: [{ kind: Tx.PUBLISH, body: map }] }));
  c.advance(4);
  assert.equal(lobby(c).maps.length, 1);
  await assert.rejects(wallet.login({ world: world(), limits: { minutes: 2 * DAY / 60_000 } }), why('Expired'));

  // Expiry counts blocks, so an idle chain pauses it. Blocks end a grant even if the browser's
  // clock stands still.
  const walk = bob(c);
  await run(wallet.login({ world: world(), limits: { minutes: 0.1 } })); // 12 blocks
  c.advance(100);
  await send(wallet, Tx.WALK, u8(4));
  walk(12);
  assert.equal(wallet.status, 'open');
  await assert.rejects(send(wallet, Tx.WALK, u8(4)), why('Expired'));
  await run(wallet.login({ world: world() }));
  clock.at += 60 * 60_000;
  assert.equal(wallet.status, 'locked');
  await assert.rejects(send(wallet, Tx.WALK, u8(4)), why('Expired'));
});

test('login rotates the access key, and lock and revoke stop it in every tab', async () => {
  const { c, wallet, send, run, world, open, store } = await joined();
  const first = wallet.grants(lobby(c))[0];
  await run(wallet.login({ world: world() }));
  c.advance(4);
  const [second, ...none] = wallet.grants(lobby(c));
  assert.equal(none.length, 0);
  assert.ok(second.current && second.serial > first.serial && !same(second.key, first.key));

  const tab = await open(); // A reload or a second tab needs no passkey.
  assert.equal(tab.status, 'open');
  await send(tab, Tx.WALK, u8(4));
  await wallet.lock();
  assert.equal(store.map.has('access'), false);
  await assert.rejects(send(tab, Tx.WALK, u8(4)), why('Locked'));
  assert.equal(tab.status, 'locked');
  assert.equal(wallet.grants(lobby(c)).length, 1); // Locking is local.

  await run(wallet.login({ world: world() }));
  c.advance(4);
  const stolen = store.map.get('access'); // As if a hostile script kept using the key.
  await run(wallet.revoke({ world: world() }));
  assert.equal(wallet.status, 'locked');
  c.advance(4);
  assert.deepEqual(wallet.grants(lobby(c)), []);
  store.map.set('access', stolen);
  await assert.rejects(send(await open(), Tx.WALK, u8(4)), why('NoGrant'));
});

test('rotations in alternating tabs revoke the latest grant and lock invalidates pinned room signers', async () => {
  const { c, wallet, world, open, run, store, clock } = await joined();
  const tab = await open(), signer = await walletSigner(store, () => clock.at);
  const first = await signer.sign(c.chain, true);
  clock.at += 3_600_000;
  await assert.rejects(signer.sign(c.chain, true), why('Expired'));
  for (const active of [wallet, tab, wallet]) {
    await run(active.login({ world: world() }));
    c.advance(4);
    assert.equal(active.grants(lobby(c)).length, 1);
    assert.deepEqual(await signer.sign(c.chain), first);
    await assert.rejects(signer.sign(c.chain, true), why('Expired'));
  }
  await tab.lock();
  await assert.rejects(signer.sign(c.chain), why('Locked'));
  await run(wallet.login({ world: world() }));
  await assert.rejects(signer.sign(c.chain), why('Locked'));
});

test('login repeats a join that never reached the chain', async () => {
  const s = setup();
  const wallet = await s.open();
  await wallet.create({ name: 'ann', world: s.world() }); // Not submitted.
  await s.run((await s.open()).login({ world: s.world() }));
  s.c.advance(4);
  assert.deepEqual(lobby(s.c).players.filter((p) => same(p.key, wallet.key)).map((p) => p.name), ['ann']);
});

test('a wallet and a seed play a whole match through the hub, across expiry and revocation', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-wallet-'));
  const { c, wallet, run, world, clock, open, store } = await joined();
  c.send(c.tx('hub', Tx.BOND, 1, u32(500)));
  c.send(c.tx('hub', Tx.PUBLISH, 2, publishBody(engine, 0, ref.MAP)));
  bob(c)(6);
  const hub = new Hub({ engine, genesis: c.genesis, seed: c.hub, dir, peers: [], map: ref.MAP });
  t.after(() => { hub.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const follow = () => { for (const cert of c.certs) hub.runtime.receive(cert); };
  follow();
  hub.setUp();
  const l = lobby(c), at = (n) => l.players.find((p) => p.name === n).entity;
  const signers = [wallet, new SeedSigner(engine, ref.seedOf('b'))];
  hub.enqueue([at('ann'), at('bob')]);
  hub.pairUp();
  const [[id, offer]] = hub.offers;
  for (const [seat, signer] of signers.entries()) {
    const { sig, serial } = await signer.open({ chain: c.chain, world: c.view().final, opening: offer.opening, map: ref.MAP });
    assert.equal(serial > 0, seat === 0);
    // The wrong key's signature, or a serial that did not sign, does not count.
    assert.throws(() => hub.sign(id, seat, sig, serial + 7), why('NoGrant'));
    assert.throws(() => hub.sign(id, 1 - seat, sig, 0), why('BadSignature'));
    hub.sign(id, seat, sig, serial);
  }
  c.send(hub.offers.get(id).tx);
  await run(wallet.revoke({ world: world() }));
  c.advance(6);
  follow();
  hub.follow();
  clearTimeout(hub.matches.get(id).wait);
  assert.deepEqual(wallet.grants(lobby(c)), []);
  assert.equal(wallet.status, 'locked');
  assert.equal((await wallet.act(hub.matches.get(id).session, 0, 4)).length, 64);
  // A second tab rotates its access key before the first move. Both tabs
  // still have to sign with the seat key pinned at opening.
  const otherTab=await open();
  await run(otherTab.login({world:world()}));
  assert.equal(same(store.map.get('seat')[0].key,store.map.get('access').key),false);
  assert.equal(store.map.get('seat')[0].secret.extractable,false);
  clock.at += DAY;
  let s = hub.matches.get(id).session;
  for (let i = 0; i < 64; i++) {
    for (const [seat, signer] of signers.entries()) {
      const action = i < 2 ? 4 - seat : 0;
      if (action) s = engine.sessionOffer(s, seat, i, action, await signer.act(s, seat, action));
    }
    s = engine.sessionTick(c.hub, s).session;
  }
  await assert.rejects(wallet.act(s, 1, 4), why('NotMine'));
  c.send(engine.sessionSettle(s));
  c.advance(4);
  assert.equal(lobby(c).leases[0].status, SETTLED);
  assert.equal(lobby(c).players.find((p) => p.name === 'ann').points, 1);
  await otherTab.lock();
  assert.equal(store.map.has('seat'),false);
  await assert.rejects(wallet.act(s,0,4),why('Locked'));
});

test('a page at an IP address is sent to localhost, and the hub answers there', async (t) => {
  const page = (url, more = {}) => { const { hostname, protocol, port, pathname } = new URL(url); return { location: { hostname, protocol, port, pathname }, isSecureContext: true, PublicKeyCredential: {}, ...more }; };
  assert.deepEqual(await passkeySupport(page('http://127.0.0.1:7100/')), { ok: false, why: 'NeedsDomain', url: 'http://localhost:7100/' });
  assert.deepEqual(await passkeySupport(page('http://[::1]:7100/')), { ok: false, why: 'NeedsDomain', url: 'http://localhost:7100/' });
  assert.deepEqual(await passkeySupport(page('http://192.168.1.4:7100/')), { ok: false, why: 'NeedsDomain' });
  assert.deepEqual(await passkeySupport(page('http://localhost:7100/')), { ok: true });
  assert.deepEqual(await passkeySupport(page('http://localhost:7100/', { PublicKeyCredential: undefined })), { ok: false, why: 'Unsupported' });
  const capable = (prf) => ({ PublicKeyCredential: { getClientCapabilities: async () => ({ 'extension:prf': prf }) } });
  assert.deepEqual(await passkeySupport(page('http://localhost:7100/', capable(false))), { ok: false, why: 'NoPrf' });
  assert.deepEqual(await passkeySupport(page('http://localhost:7100/', capable(true))), { ok: true });

  const port = await new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });
  const server = await serve({ port, runtime: null, genesis: u8(7), wasm: u8(0) });
  t.after(() => server.close());
  const get = (origin) => fetch(`http://127.0.0.1:${port}/genesis`, { headers: { origin, connection: 'close' } });
  for (const host of ['127.0.0.1', 'localhost']) {
    const res = await get(`http://${host}:${port}`);
    assert.deepEqual([res.status, res.headers.get('access-control-allow-origin')], [200, `http://${host}:${port}`]);
  }
  for (const bad of [`http://localhost:${port + 1}`, `https://localhost:${port}`, `http://localhost.example:${port}`, 'null']) assert.equal((await get(bad)).status, 403, bad);
  assert.equal((await fetch(`http://localhost:${port}/genesis`, { headers: { connection: 'close' } })).status, 200);
});

test('a lost replacement cannot orphan the original on-chain grant', async () => {
  const { wallet, c, open, run, world } = await joined();
  await wallet.login({ world: world() }); // discard both transactions
  const next = await open();
  await run(next.login({ world: world() }));
  c.advance(4);
  assert.deepEqual(next.grants(lobby(c)).map(g => g.current), [true]);
});

test('an operator behind a finalized access grant waits before queueing or checking the seat', async t => {
  const { c, open, world } = setup();
  const wallet = await open();
  const [join, grant] = (await wallet.create({ name: 'ann', world: world() })).txs;
  c.send(c.tx('hub', Tx.BOND, 1, u32(500)));
  c.send(c.tx('hub', Tx.PUBLISH, 2, publishBody(engine, 0, ref.MAP)));
  c.send(join);
  bob(c)(3);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-lag-'));
  const hub = new Hub({ engine, genesis: c.genesis, seed: c.hub, dir, peers: [], map: ref.MAP });
  t.after(() => { hub.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (const cert of c.certs) hub.runtime.receive(cert);
  hub.setUp();
  const seen = c.certs.length;
  const [ann, bobId] = ['ann', 'bob'].map(n => lobby(c).players.find(p => p.name === n).entity);
  const post = (path, data) => hub.answer('POST', new URL('https://hub.example/' + path),
    () => new TextEncoder().encode(JSON.stringify(data)));
  c.send(grant);
  c.advance(4);
  const height = c.view().height;
  assert.ok(height > hub.node.view().height);
  await assert.rejects(post('queue', { who: ann, height }), { status: 425 });
  assert.deepEqual(hub.waiting, []);
  // A grant can also arrive between matchmaking and signing.
  hub.enqueue([ann, bobId]);
  hub.pairUp();
  const [[id, offer]] = hub.offers;
  const { sig, serial } = await wallet.open({ chain: c.chain, world: c.view().final, opening: offer.opening, map: ref.MAP });
  assert.throws(() => hub.sign(id, 0, sig, serial), why('NoGrant'));
  const request = { id, seat: 0, serial, sig: hex(sig), height };
  await assert.rejects(post('sign', request), { status: 425 });
  assert.equal(hub.syncWaits, 2);
  assert.equal(offer.sigs[0], null);
  for (const cert of c.certs.slice(seen)) hub.runtime.receive(cert);
  await post('sign', request);
  assert.deepEqual(offer.sigs[0], sig);
});
