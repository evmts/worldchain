import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { boot, until } from './harness.mjs';

import { authenticator } from './browser.mjs';

test('Chrome PRF unlocks an access key and revokes it through four validators',()=>boot(7560,async({net})=>{
  const browser=await chromium.launch({channel:process.env.CHROME_CHANNEL||undefined});
  try{
    const page=await browser.newPage();
    await authenticator(page);
    // The origin must be a WebAuthn relying party. Start with the hub's public
    // metadata resource rather than depending on UI initialization.
    await page.goto(net.hub.replace('127.0.0.1','localhost')+'/info');
    const state=await page.evaluate(async()=>{
      const {Engine,unhex}=await import('/world.mjs');
      const {Wallet}=await import('/wallet.mjs');
      const {Client}=await import('/client.mjs');
      const bytes=async p=>new Uint8Array(await(await fetch(p)).arrayBuffer());
      const info=await(await fetch('/info')).json();
      const genesis=await bytes('/genesis');
      const engine=await Engine.load(await bytes('/world.wasm'),genesis);
      const storage=new Map();
      const store={
        get:k=>storage.get(k),put:(k,v)=>storage.set(k,structuredClone(v)),drop:k=>storage.delete(k),
        once(k,v){if(!storage.has(k))this.put(k,v);return this.get(k);},
      };
      const wallet=new Wallet({engine,chain:unhex(info.chain),epochMs:info.epochMs,store});
      const c=new Client({engine,genesis,hub:location.origin,validators:info.peers,signer:wallet});
      await c.start();
      const send=async promise=>{
        const {txs}=await promise;
        c.key=wallet.key;
        for(const tx of txs)c.submit(tx);
      };
      globalThis.testWallet={c,wallet,send};
      await send(wallet.create({name:'Jade',world:c.raw.predicted,limits:{minutes:5}}));
      return wallet.status;
    });
    assert.equal(state,'open');
    const count=()=>page.evaluate(()=>{const {wallet,c}=testWallet;return wallet.grants(c.final).length;});
    await until('grant final',async()=>await count()===1);
    assert.equal(await page.evaluate(async()=>{
      const {c,wallet,send}=testWallet;
      await c.walk(c.me.x?3:4);
      await send(wallet.revoke({world:c.raw.predicted}));
      return wallet.status;
    }),'locked');
    await until('revocation final',async()=>await count()===0);
  }finally{await browser.close();}
},{epochMs:300}));
