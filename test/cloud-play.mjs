// External smoke test, using two isolated Chromium profiles with independent PRF passkeys.
// The target is a disposable playtest network. A run creates two accounts and one game.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright-core';
import { authenticator } from './browser.mjs';
import { until } from './harness.mjs';

const target = new URL(process.argv[2]);
const origin = target.origin;
const pin = target.hash && new URLSearchParams(target.hash.slice(1)).get('chain');
assert.ok(pin && /^[0-9a-f]{64}$/.test(pin), 'Provide a trusted /#chain=<id> URL');
const local = ['127.0.0.1','localhost'].includes(target.hostname);
assert.ok(local || target.protocol==='https:');
const password = process.env.PLAYTEST_PASSWORD;
const credentials = password ? { httpCredentials:{origin,username:'player',password} } : {};
const browser = await chromium.launch({channel:process.env.CHROME_CHANNEL||undefined});
const pages=[],errors=[];
const suffix=randomBytes(3).toString('hex');
const title='Drift '+suffix;
const stage = label => console.log(label, Math.round(performance.now())+'ms');
async function player(width) {
  const page=await browser.newPage({viewport:{width,height:860},isMobile:width<500,hasTouch:width<500,...credentials});
  pages.push(page);
  page.setDefaultTimeout(30000);
  await authenticator(page);
  page.on('pageerror',e=>errors.push(e.message));
  page.on('response',r=>{ if(new URL(r.url()).pathname==='/sign' && r.status()===422)r.text().then(why=>errors.push('/sign '+(/^[A-Za-z]{1,32}$/.test(why)?why:'refused'))); if(r.status()>=500)errors.push(new URL(r.url()).pathname+' '+r.status()); });
  return page;
}
try {
  const ann=await player(1200);
  await ann.goto(target.href);
  await ann.waitForSelector('#featured:enabled');
  stage('Verified lobby');
  await ann.click('nav [data-page="1"]');
  await ann.fill('#field-name',title);
  await ann.press('#field-name','Enter');
  await ann.click('#deploy');
  await ann.fill('#wallet-name','a'+suffix);
  await ann.click('#unlock');
  await ann.waitForSelector('#create');
  await ann.click('#deploy');
  const game=ann.locator('#games button').filter({hasText:title});
  await game.click();
  await ann.context().grantPermissions(['clipboard-read','clipboard-write'],{origin});
  await ann.click('#copy-link');
  const link=await ann.getAttribute('#copy-link','data-url');
  await until('copied immutable link',async()=>await ann.evaluate(()=>navigator.clipboard.readText())===link);
  assert.equal(new URL(link).origin,origin);
  assert.equal(new URLSearchParams(new URL(link).hash.slice(1)).get('chain'),pin);
  stage('Published and pinned');
  const bob=await player(390);
  const broken=new URL(link), fragment=new URLSearchParams(broken.hash.slice(1));
  fragment.set('digest','0'.repeat(64));
  broken.hash=fragment;
  await bob.goto(broken.href);
  await bob.waitForSelector('body[data-share=mismatch]');
  assert.equal(await bob.getAttribute('body','data-phase'),'new');
  await bob.goto(link);
  await bob.waitForSelector('body[data-share=opened]');
  assert.equal(await bob.textContent('#game-name'),title+' · v1');
  assert.equal(await bob.getAttribute('#copy-link','data-url'),link);
  assert.ok(await bob.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await bob.fill('#name','b'+suffix);
  await bob.locator('#join button').click();
  await bob.click('#unlock');
  await bob.waitForSelector('#play:enabled');
  stage('Second wallet verified link');
  await Promise.all(pages.map(p=>p.click('#play')));
  await Promise.all(pages.map(p=>p.waitForSelector('body[data-phase=match]')));
  stage('In channel');
  await ann.keyboard.press('ArrowRight');
  await bob.locator('[data-move="3"]').click();
  if (process.send && local) {
    await until('signed ticks before restart', async()=>Number(await ann.getAttribute('#tick','max'))>=5);
    process.send('restart');
  }
  await Promise.all(pages.map(p=>p.waitForSelector('body[data-phase=settled]',{timeout:60000})));
  const result=await until('both browsers, operator and four validators to agree',async()=>{
    const roots=await Promise.all(pages.map(p=>p.getAttribute('body','data-state')));
    const heads=await ann.evaluate(async()=>Promise.all(['','/v/0','/v/1','/v/2','/v/3'].map(async p=>(await fetch(p+'/health')).json())));
    return heads.every(h=>h.chain===pin&&h.hash===heads[0].hash&&roots.every(root=>root===h.state)) && heads[0];
  },30000);
  assert.deepEqual(errors,[]);
  console.log('Settled', JSON.stringify({chain:pin,height:result.height,state:result.state}));
} catch(e) {
  for(const page of pages)console.error(await page.evaluate(()=>({phase:document.body.dataset.phase,share:document.body.dataset.share,
    status:document.querySelector('#status')?.textContent,notice:document.querySelector('#notice')?.textContent,
    receipt:document.querySelector('#receipt')?.textContent})).catch(()=>null));
  console.error(errors.slice(0,5));
  throw e;
} finally { await browser.close(); }
