// The wallet in Chromium, with its virtual authenticator: real WebAuthn, PRF, WebCrypto and IndexedDB.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { boot } from './harness.mjs';

/** Runs in the page. Loads the wallet from the hub, with a client that only follows and submits. */
async function load() {
  const [{ Engine, Tx, u8 }, { Client }, wallet] = await Promise.all(['world', 'client', 'wallet'].map((n) => import(`/${n}.mjs`)));
  const bytes = async (path) => new Uint8Array(await (await fetch(path)).arrayBuffer());
  const genesis = await bytes('/genesis'), engine = await Engine.load(await bytes('/world.wasm'), genesis);
  const db = await new Promise((ok, no) => {
    const r = indexedDB.open('wallet-test', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
  const run = (mode, f) => new Promise((ok, no) => {
    const t = db.transaction('kv', mode), r = f(t.objectStore('kv'));
    t.oncomplete = () => ok(r.result);
    t.onabort = () => no(t.error);
  });
  const store = {
    get: (k) => run('readonly', (s) => s.get(k)), put: (k, v) => run('readwrite', (s) => s.put(v, k)), drop: (k) => run('readwrite', (s) => s.delete(k)),
    once: async (k, v) => { if (await store.get(k) === undefined) await store.put(k, v); return store.get(k); },
  };
  const info = await (await fetch('/info')).json();
  const client = new Client({ engine, genesis, seed: crypto.getRandomValues(new Uint8Array(32)), hub: location.origin, validators: info.peers });
  await client.start();
  const w = await new wallet.Wallet({ engine, chain: client.chain, epochMs: info.epochMs, store }).load();
  const until = async (f) => { for (let i = 0; i < 500; i++) { if (f()) return; await new Promise((ok) => setTimeout(ok, 30)); } throw Error('timed out'); };
  const submit = async (promise) => {
    for (const tx of (await promise).txs) client.submit(tx);
    await until(() => w.grants(client.final).some((g) => g.current));
  };
  const walk = () => w.send(Tx.WALK, u8(4), { chain: client.chain, world: () => client.raw.predicted, submit: (tx) => client.submit(tx) });
  window.t = { w, client, submit, walk, store, until, world: () => client.raw.predicted, why: (p) => p.then(() => 'accepted', (e) => e.why ?? String(e)) };
}

test('Chromium creates, reloads, locks and restores a passkey wallet', { timeout: 90_000 }, () => boot(7270, async ({ net }) => {
  const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || undefined });
  try {
    const page = await browser.newPage();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
      protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true, hasPrf: true, isUserVerified: true, automaticPresenceSimulation: true,
    } });
    const support = () => page.evaluate(async () => (await import('/wallet.mjs')).passkeySupport());
    await page.goto(net.hub);
    const local = net.hub.replace('127.0.0.1', 'localhost');
    assert.deepEqual(await support(), { ok: false, why: 'NeedsDomain', url: `${local}/` });
    await page.goto(local);
    assert.deepEqual(await support(), { ok: true });

    await page.evaluate(load);
    const made = await page.evaluate(async () => {
      await t.submit(t.w.create({ name: 'ann', world: t.world() }));
      await t.walk();
      const { secret } = await t.store.get('access');
      return { status: t.w.status, extractable: secret.extractable, key: [...t.w.key] };
    });
    assert.deepEqual([made.status, made.extractable, made.key.length], ['open', false, 32]);

    // After a reload the access key works at once. A user who fails verification gets nothing.
    await page.reload();
    await page.evaluate(load);
    const reloaded = await page.evaluate(async () => {
      await t.until(() => t.w.grants(t.client.final).some((g) => g.current));
      const out = { status: t.w.status, key: [...t.w.key], walk: await t.why(t.walk()) };
      await t.w.lock();
      return { ...out, locked: await t.why(t.walk()) };
    });
    assert.deepEqual([reloaded.status, reloaded.key, reloaded.walk, reloaded.locked], ['open', made.key, 'accepted', 'Locked']);
    // Reopen the locked wallet in a fresh document and rotate its grant.
    await page.reload();
    await page.evaluate(load);
    const again = await page.evaluate(async () => {
      if (t.w.status !== 'locked') throw Error('Reload lost wallet lock');
      await t.until(()=>t.w.grants(t.client.final).length===1);
      try { await t.submit(t.w.login({ world: t.world() })); }
      catch (e) { throw Error('login '+e.why+' '+e.cause?.name+' '+e.cause?.message); }
      const walk = await t.why(t.walk());
      for (const tx of (await t.w.revoke({ world: t.world() })).txs) t.client.submit(tx);
      await t.until(() => t.w.grants(t.client.final).length === 0);
      return { walk, status: t.w.status, grants: t.w.grants(t.client.final).length };
    });
    assert.deepEqual(again, { walk: 'accepted', status: 'locked', grants: 0 });

    // A rejected verification can lock the authenticator for subsequent
    // requests. Exercise that condition last and verify no key was installed.
    await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: false });
    const denied=await page.evaluate(async()=>{
      const login=await t.why(t.w.login({world:t.world()}));
      return [login,t.w.status,await t.why(t.walk()),t.w.grants(t.client.final).length];
    });
    assert.ok(['NotVerified','Cancelled'].includes(denied[0]));
    assert.deepEqual(denied.slice(1),['locked','Locked',0]);
  } finally { await browser.close(); }
}));
