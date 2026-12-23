import test from 'node:test';
import assert from 'node:assert/strict';
import {boot, play, until} from './harness.mjs';
import {Arcade, deploy, published, playback, watch} from '../web/catalog.mjs';
import {blob, u32, Refused} from '../web/world.mjs';
import {engine, seated} from './solo.mjs';
import {MAP} from './ref.mjs';

test('a lease overrides navigation and a hub cannot substitute a game or operator', () => {
  const app = new Arcade(engine);
  app.dispatch(1);
  app.dispatch(15);
  assert.throws(() => app.dispatch(15),Refused);
  app.dispatch(17,4);
  assert.equal(app.page,0);
  assert.equal(app.game,4);
  app.dispatch(11,4);
  assert.throws(() => app.dispatch(10,3), Refused);
  app.dispatch(13,4);
  assert.throws(() => app.dispatch(1),Refused);
  app.dispatch(14);
  app.dispatch(1);
  const opened = blob(seated().opening);
  engine.call(103,u32(4),u32(1),opened);
  assert.throws(() => engine.call(103,u32(5),u32(1),opened),Refused);
  assert.throws(() => engine.call(103,u32(4),u32(2),opened),Refused);
});

test('catalog pins game and publisher, matches separate queues and verifies spectator replay', { timeout: 65_000 }, () => boot(7550, async ({net,player,down,up})=>{
  const [a,b,c,d] = await Promise.all(['Nova','Rio','Rowan','Pax'].map(n=>player(n)));
  await until('default game',()=>[a,b,c,d].every(p=>p.final.maps.length && p.final.players.length===5));
  const base = a.final.maps[0].entity;
  const {publisher,digest} = await deploy(a,MAP);
  const custom = await until('game finality',()=>published(b,publisher,digest));
  assert.equal(published(b,b.me.entity,digest),0);
  assert.notEqual(base,custom);
  await until('everyone sees publication',()=>[a,b,c,d].every(p=>published(p,publisher,digest)===custom));
  await down('hub'); await up('hub');
  assert.deepEqual(await b.content(b.final.maps.find(m=>m.entity===custom).row),MAP);
  const invalid=MAP.slice();invalid[0]^=1;
  await assert.rejects(deploy(b,invalid),Refused);
  await a.queue(custom);await b.queue(base);
  await until('different releases remain separate while the hub pairs', async()=> {
    const h = await fetch(net.hub + '/info').then(r=>r.json());
    return h.hub != null;
  });
  await c.queue(custom); await d.queue(base);
  await until('four seats',()=>[a,b,c,d].every(p=>p.match));
  assert.equal(a.match.id,c.match.id);
  assert.equal(b.match.id,d.match.id);
  assert.notEqual(a.match.id,b.match.id);
  const stop=play(a,b,c,d);
  try {
    const lease=await until('spectator sees a verified lease',()=>d.final.leases.find(l=>l.entity===a.match.lease));
    assert.equal(lease.map,custom);
    const spectator=await watch(d,lease);
    const view=await until('at least 5 signed ticks',async()=>{const next=await spectator.read();return next.tick>=5&&next;});
    assert.deepEqual(playback(net.engine,spectator.start,spectator.ticks).root,view.root);
    const bad=spectator.ticks.map(t=>t.slice());bad[2][140]^=1;
    assert.throws(()=>playback(net.engine,spectator.start,bad), Refused);
    await until('both tables settle',()=>[a,b,c,d].every(p=>p.last?.outcome==='settled'),35_000);
    await until('spectator recovers all terminal ticks after settlement',async()=>(await spectator.read()).finished);
    assert.equal(spectator.ticks.length,64);
  }finally{stop();}
}, {epochMs:220,tickMs:75}));

test('leaving while the signed offer is being saved does not lock a seat', {timeout:40000},()=>boot(7590,async({player})=>{
  const ann=await player('ann'), bob=await player('bob');
  await until('map and peers',()=>[ann,bob].every(p=>p.final.maps.length&&p.final.players.length===3));
  const barrier=Promise.withResolvers();
  let saving=false, released=false;
  const put=ann.store.put.bind(ann.store);
  ann.store.put=async(key,value)=>{
    if(key==='offers'&&value.length){
      saving=true;
      await barrier.promise;
      released=true;
    }
    await put(key,value);
  };
  await Promise.all([ann.queue(),bob.queue()]);
  try{
    await until('signature ready',()=>saving&&bob.offers.length);
    await ann.leaveQueue();
  }finally{barrier.resolve();}
  await until('stored',()=>released);
  // Advance the chain with a real transaction after both signatures exist.
  const before=ann.height;
  ann.walk(ann.me.x?3:4);
  await until('following block',()=>ann.height>before&&bob.height>before);
  assert.equal(ann.me.lease,null);
  assert.equal(bob.me.lease,null);
  assert.equal(ann.match,null);
  assert.equal(bob.match,null);
},{epochMs:250}));
