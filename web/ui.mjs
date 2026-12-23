// The page. Everything here is `local` state: it draws, tweens and reads keys, and nothing it
// holds can reach consensus except through `Client`.
//
// `#chain=<hex>` pins the expected chain id. `#chain=<hex>&map=<id>&digest=<hex>` opens a
// verified published game after sync without joining or signing. `#auto=<name>` joins, walks and plays by itself.
import { Engine, hex, cat, NO_SEED, parseGenesis, LIVE, unhex, Reader, unb64 } from './world.mjs';
import { Client, bot } from './client.mjs';

const $ = (id) => document.getElementById(id);
const hash = new URLSearchParams(location.hash.slice(1));
const sharing = hash.has('map') || hash.has('digest');
const autoplay = !sharing && hash.has('auto');
async function bytes(path) {
  const res = await fetch(path);
  if (!res.ok) throw Error(`Cannot load ${path} (${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
}

class IdbStore {
  constructor(name) {
    this.db = new Promise((ok, no) => {
      const r = indexedDB.open(name, 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => ok(r.result);
      r.onerror = () => no(r.error);
    });
  }
  async run(mode, f) {
    const tx = (await this.db).transaction('kv', mode);
    return new Promise((ok, no) => {
      const r = f(tx.objectStore('kv'));
      tx.oncomplete = () => ok(r.result);
      tx.onabort = () => no(tx.error);
    });
  }
  // Read and create in a single transaction so simultaneous tabs agree.
  async once(k, value) {
    const tx = (await this.db).transaction('kv', 'readwrite');
    return new Promise((ok, no) => {
      const table = tx.objectStore('kv');
      const read = table.get(k);
      read.onsuccess = () => { if (read.result === undefined) table.add(value, k); };
      tx.oncomplete = () => ok(read.result ?? value);
      tx.onabort = () => no(tx.error);
    });
  }
  get(k) { return this.run('readonly', (s) => s.get(k)); }
  put(k, v) { return this.run('readwrite', (s) => s.put(v, k)); }
  drop(k) { return this.run('readwrite', (s) => s.delete(k)); }
}

async function boot(onChange) {
  const genesis = await bytes('/genesis');
  const pins = new IdbStore('worldchain-networks');
  const chainId = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', cat(new TextEncoder().encode('wc/genesis\0'), genesis))));
  const expected = hash.get('chain') ?? await pins.get('genesis');
  if (expected !== null && expected !== undefined && expected !== chainId) throw Error('This hub serves a different chain.');
  const engine = await Engine.load(await bytes('/world.wasm'), genesis);
  if (hex(engine.nodeView(engine.nodeNew(genesis)).chain) !== chainId) throw Error('Invalid genesis.');
  if (!hash.has('chain') && await pins.once('genesis', chainId) !== chainId) throw Error('Chain changed during setup.');
  const info = await (await fetch('/info')).json();
  if (info.chain !== chainId) throw Error('Wrong hub.');
  const chain = unhex(chainId);
  const testKey='wc-auto-'+chainId;
  const auto=!sharing && (autoplay||sessionStorage.getItem(testKey));

  let wallet, seed, store;
  if(auto) {
    if(!sessionStorage.getItem(testKey))sessionStorage.setItem(testKey,hex(crypto.getRandomValues(new Uint8Array(NO_SEED.length))));
    seed=unhex(sessionStorage.getItem(testKey));
    store=new IdbStore('worldchain-auto-'+chainId+'-'+hex(engine.public(seed)));
  } else {
    store=new IdbStore('worldchain-v3-'+chainId);
    wallet=new Wallet({engine,chain,epochMs:parseGenesis(genesis).epochMs,store});
    await wallet.load();
  }
  const client=new Client({ engine, genesis, seed, signer:wallet, hub:location.origin, validators:info.peers,
    store, onChange, rollback:{tickMs:info.tickMs} });
  return { engine, chainId, client, wallet, info, store };
}

import { Wallet } from './wallet.mjs';
import { account } from './account.mjs';
import { Arcade, deploy, published, watch, playback, shareUrl, parseShare, verifySharedMap, copyText } from './catalog.mjs';
import { editor, element, button } from './arcade.mjs';
import { practice, suggest, describe } from './studio.mjs';
import { cover, arena, court, platform } from './view.mjs';
import { pong, Practice, platformer } from './pong.mjs';

let timeout;
function notify(message) {
  clearTimeout(timeout);
  $('notice').textContent=message;
  timeout=setTimeout(()=>$('notice').textContent='',5200);
}

try { await mount(); }
catch(e) {
  document.body.dataset.phase='unavailable';
  $('notice').textContent=$('status').textContent=e.why??e.message;
  console.error('Boot failed',e.why??e.message);
}

async function mount() {
  const {engine,chainId,client,wallet,info,store}=await boot(paint);
  if(navigator.serviceWorker && wallet && navigator.onLine){
    navigator.serviceWorker.register('/offline.mjs?'+info.shell,{type:'module'})
      .catch(()=>notify('Offline installation unavailable'));
  }
  const app=new Arcade(engine);
  const local={seen:new Map(),sprites:new Map()};
  const catalog=new Map(), loading=new Set();
  let workspace, profile, pending, solo, observing, history, paused, selected, shared=null, ready=false;
  let activeSet='', activeId='', intent=0, input=0;
  const board=$('board'),ctx=board.getContext('2d');
  addEventListener('online',paint);addEventListener('offline',paint);
  const classic=()=>catalog.get(info.defaultGame)??Array.from(catalog.values()).find(g=>g.kind==='classic');
  const matchGame=()=>client.final.leases.find(l=>l.entity===client.match?.lease)?.map;
  const flow=async f=>{
    try{return await f();}
    catch(e){notify(e.why==='Seated'?'Leave the queue or finish the match first.':e.why??e.message);}
    finally{paint();}
  };

  function renderPage(){
    const section=['library','create','network','wallet','table','table','table'][app.page];
    for(const s of document.querySelectorAll('main>section'))s.hidden=s.id!==section;
    for(const b of document.querySelectorAll('nav [data-page]'))b.classList.toggle('active',Number(b.dataset.page)===app.page);
    if(section!=='table'){solo=null;observing=null;paused=null;input=0;}
    if(app.page!==5)solo=null;
    if(!(app.flags&8))observing=null;
    scrollTo(0,0);
  }
  function go(page,id){
    if(shared){shared=null;delete document.body.dataset.share;}
    app.dispatch(page,id);
    renderPage();paint();
  }
  for(const b of document.querySelectorAll('[data-page]'))b.onclick=()=>flow(()=>go(Number(b.dataset.page)));
  $('back').onclick=()=>flow(()=>go(0));
  $('origin').textContent=location.origin;
  $('genesis').textContent=chainId;
  $('connect').onsubmit=e=>{
    e.preventDefault();
    flow(()=>{
      const url=new URL($('url').value);
      if(!(url.protocol==='https:'||url.protocol==='http:'&&['localhost','127.0.0.1'].includes(url.hostname))||url.username||url.password)throw Error('Choose a trusted HTTPS or loopback hub.');
      window.open(url.origin+'/#chain='+$('pin').value+($('fast-sync').checked?'&sync=checkpoint':''),'_blank','noopener,noreferrer');
    });
  };
  $('apply').onclick=()=>flow(()=>{
    client.configureRollback({delayMs:$('delay').valueAsNumber,dropEvery:$('drop').valueAsNumber});
    notify('Simulator settings applied');
  });
  function lobby(id){
    selected=id;paused=null;
    if(id)go(10,id);else go(4);
  }
  $('lobby').onclick=()=>flow(()=>lobby(classic()?.id));
  $('practice-map').onclick=()=>flow(()=>practiceGame(catalog.get(selected).bytes));
  $('remix').onclick=()=>flow(()=>{go(1);workspace.load(catalog.get(selected).bytes);});
  $('share-url').onfocus=$('share-url').onclick=()=>{
    $('share-url').select();
    $('share-url').setSelectionRange(0,$('share-url').value.length);
  };
  $('copy-link').onclick=()=>flow(async()=>{
    const picked=catalog.get(selected);
    if(!picked)throw Error('Waiting for game publication.');
    const url=shareUrl({origin:location.origin,chain:chainId,map:picked.id,digest:hex(picked.digest)});
    $('share-url').value=url;
    $('copy-link').dataset.url=url;
    if(await copyText(url)==='copied'){
      $('share-url').hidden=true;
      notify('Game link copied');
    }else{
      $('share-url').hidden=false;
      $('share-url').focus();
      $('share-url').select();
      $('share-url').setSelectionRange(0,url.length);
      notify('Clipboard unavailable. Copy the selected link.');
    }
  });
  $('featured').onclick=()=>flow(()=>lobby(classic().id));
  $('solo').onclick=()=>flow(()=>practiceGame(classic().bytes));
  $('play').onclick=()=>flow(async()=>{
    if(wallet && (wallet.status!=='open'||!wallet.grants(client.final).some(g=>g.current&&g.expires>client.height&&g.actions>0))){
      intent=4;go(3);notify('Unlock or renew your access key before playing.');return;
    }
    if(!selected)throw Error('Waiting for game publication.');
    app.dispatch(11,selected);paint();
    try { await client.queue(selected,info.hub??undefined); }
    catch(e){if(!client.match)app.dispatch(12);throw e;}
  });
  $('leave').onclick=()=>flow(async()=>{app.dispatch(12);await client.leaveQueue();});
  $('face').onclick=()=>flow(()=>client.setAvatar(crypto.getRandomValues(new Uint8Array(32))));
  $('join').onsubmit=e=>{
    e.preventDefault();
    flow(()=>{if(wallet){intent=4;go(3);$('wallet-name').value=$('name').value;}else return client.join($('name').value);});
  };

  const releases=await store.get('releases')??new Map();
  function saveReleases(){
    store.put('releases',new Map(releases)).catch(()=>notify('Could not save pending releases.'));
  }
  $('dismiss').onclick=()=>{
    app.dispatch(16);pending=null;
    $('receipt').textContent='Still checking for late finality. You can retry this build.';
    paint();
  };
  async function publish(bytes) {
    return flow(async()=>{
      if(!client.me||wallet?.status==='locked'){intent=1;go(3);return;}
      app.dispatch(15);$('receipt').textContent='Awaiting approval';paint();
      try {
        await store.put('game-'+hex(engine.contentDigest(bytes)),bytes);
        const release=await deploy(client,bytes);
        pending=hex(release.digest);
        releases.set(pending,release);saveReleases();
        $('receipt').textContent='Waiting for finality';
      }catch(e){app.dispatch(16);$('receipt').textContent='Deployment stopped';throw e;}
    });
  }
  const fast = !hash.has('auto') && hash.has('chain') && hash.get('sync') === 'checkpoint';
  await client.start({ acceptCheckpoint: fast ? () => confirm(
    'Trust the validator quorum for earlier history? OK starts at a signed checkpoint. Cancel verifies every block from genesis.'
  ) : undefined });
  workspace=await editor(engine,store,{play:bytes=>flow(()=>practiceGame(bytes)),publish,notify});
  if(wallet)profile=await account({client,wallet,flow,notify});
  else $('keys').textContent='Test player in this tab';
  function armShare(rawHash){
    try{
      const parsed=parseShare(rawHash);
      if(!parsed)return;
      if(parsed.chain!==chainId){
        shared=null;
        document.body.dataset.share='mismatch';
        notify('This hub serves a different chain.');
        return;
      }
      shared=parsed;
      document.body.dataset.share='syncing';
      clearTimeout(timeout);
      $('notice').textContent='Syncing shared game #'+shared.map+'…';
    }catch(e){
      shared=null;
      document.body.dataset.share='invalid';
      notify(e.message);
    }
  }
  function resolveShare(){
    if(!shared||!ready||!client.final)return;
    if(client.match){shared=null;delete document.body.dataset.share;return;}
    if(client.wanted||(app.flags&7))return;
    const loaded=catalog.get(shared.map);
    let check;
    try{
      check=verifySharedMap(engine,client.final,shared,loaded?.bytes);
    }catch(e){
      shared=null;
      document.body.dataset.share='mismatch';
      notify(e.why??e.message);
      return;
    }
    if(check.status!=='verified')return;
    const id=shared.map;
    shared=null;
    document.body.dataset.share='opened';
    flow(()=>lobby(id));
    notify('Opened shared game #'+id);
  }
  addEventListener('hashchange',()=>{armShare(location.hash);resolveShare();});
  $('notice').textContent='';
  ready=true;
  if(!client.match)armShare(location.hash);
  if(autoplay||(client.shadow&&!shared))app.dispatch(4);
  if(!sharing&&hash.has('game')&&!client.match){
    const encoded=hash.get('game');
    if(encoded.length>684)throw Error('Game too large');
    const bytes=unb64(encoded);
    describe(engine,bytes);
    app.dispatch(1);
    const load=button('Import shared game',()=>{
      workspace.load(bytes);
      load.remove();
      window.history.replaceState(null,'','/#chain='+chainId);
    });
    load.className='primary';
    $('create').querySelector('.line').append(load);
  }
  renderPage();paint();

  function card(title,detail,draw,action){
    const canvas=element('canvas','',{width:640,height:342});
    draw(canvas);
    const c=button('',()=>flow(action));c.className='card';
    c.append(canvas,element('strong',title),element('span',detail));return c;
  }
  function games(){
    const children=Array.from(catalog.values()).sort((a,b)=>b.id-a.id).map(game=>
      card(game.name,'Online · #'+game.id+' · '+game.publisher,c=>cover(c,game.tiles,game.id),()=>lobby(game.id)));
    children.push(card('Pong','Practice · vs CPU',c=>court(c,pong(engine,[]),true),()=>practiceGame(null)));
    children.push(card('Sky Steps','Practice · platformer',c=>platform(c,platformer(engine,[])),()=>practiceGame(null,true)));
    for(const bytes of workspace.library){
      const g=describe(engine,bytes);
      if(g.name===classic()?.name)continue;
      children.push(card(g.name,'Practice · '+g.spec.motion,c=>cover(c,g.tiles,children.length),()=>practiceGame(bytes)));
    }
    $('games').replaceChildren(...children);
    if(classic())cover($('art'),classic().tiles);
    $('featured').disabled=$('solo').disabled=!classic();
  }
  async function cachedContent(row){
    const key='game-'+hex(row.slice(8));
    try{
      const bytes=await store.get(key);
      if(bytes){engine.checkContent(row,bytes);return bytes;}
    }catch{ /* Fetch a verified replacement if local storage is unavailable or corrupt. */ }
    const bytes=await client.content(row);
    if(bytes)await store.put(key,bytes).catch(()=>notify('Game available online only'));
    return bytes;
  }
  function refreshCatalog(){
    for(const {entity:id,row} of client.final.maps){
      if(catalog.has(id)||loading.has(id))continue;
      loading.add(id);
      cachedContent(row).then(bytes=>{
        if(!bytes){setTimeout(()=>{loading.delete(id);refreshCatalog();},3000);return;}
        try{
          const owner=new Reader(row.slice(4)).u32();
          const publisher=client.final.players.find(p=>p.entity===owner)?.name??'#'+owner;
          catalog.set(id,{...describe(engine,bytes),id,bytes,publisher});
          loading.delete(id);games();resolveShare();
        }catch(e){
          if(shared&&shared.map===id){shared=null;document.body.dataset.share='mismatch';}
          notify('Cannot display game #'+id+' · '+(e.why??e.message));
        }
      });
    }
    const live=client.final.leases.filter(l=>l.status===LIVE);
    const ids=live.map(l=>l.entity).join(',');
    if(ids!==activeSet){
      activeSet=ids;
      $('spectate').hidden=!live.length;
      $('matches').replaceChildren(...live.map(l=>button('Watch match #'+l.entity,()=>flow(async()=>{
        const log=await watch(client,l);
        const view=await log.read();
        app.dispatch(18,l.map);
        observing={...log,lease:l.entity,view};
        paused=null;renderPage();
      }))));
    }
  }
  games();
  function practiceGame(bytes,steps=false){
    if(shared){shared=null;delete document.body.dataset.share;}
    app.dispatch(5);
    const sim=bytes?null:new Practice(engine,steps);
    solo={bytes,inputs:[],steps,sim,name:bytes?describe(engine,bytes).name:steps?'Sky Steps':'Pong',
      view:bytes?practice(engine,bytes,[]):sim.view};
    held.clear();
    input=0;paused=null;renderPage();paint();
  }
  $('again').onclick=()=>flow(()=>practiceGame(solo.bytes,solo.steps));
  $('tick').oninput=()=>flow(()=>{
    const n=$('tick').valueAsNumber;
    if(solo)paused=solo.bytes?practice(engine,solo.bytes,solo.inputs.slice(0,n)):solo.sim.at(n);
    else if(client.match)paused=client.scrub(n);
    else { const log=observing??history;paused=playback(engine,log.start,log.ticks.slice(0,n)); }
  });
  $('resume').onclick=()=>{paused=null;paint();};
  setInterval(async()=>{
    const log=observing;
    if(!log||log.busy||log.done)return;
    log.busy=true;
    try{
      log.view=await log.read();
      log.done=log.view.finished;
      if(!log.done&&!client.final.leases.some(l=>l.entity===log.lease&&l.status===LIVE)){
        log.done=true;log.incomplete=true;
      }
      paint();
    }catch(e){log.done=true;log.incomplete=true;notify(e.message);}
    finally{log.busy=false;}
  },300);

  const held=new Set();
  const keys={ArrowUp:1,ArrowDown:2,ArrowLeft:3,ArrowRight:4,w:1,s:2,a:3,d:4};
  function move(direction){
    if($('table').hidden||observing||paused)return;
    if(solo){input=direction;if(!solo.bytes)held.add(direction);}
    else if(client.match)flow(()=>client.act(direction));
    else if(client.shadow)flow(()=>client.walk(direction));
  }
  const dialog=$('commands'), search=dialog.querySelector('input');
  function results(){
    const items=[...document.querySelectorAll('.tabs button,#account,#games button')];
    dialog.querySelector('div').replaceChildren(...items.filter(b=>b.textContent.toLowerCase().includes(search.value.toLowerCase())).map(b=>button(b.querySelector('strong')?.textContent??b.textContent,()=>{dialog.close();b.click();})));
  }
  $('search').onclick=()=>{search.value='';results();dialog.showModal();search.focus();};
  search.oninput=results;
  search.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();dialog.querySelector('button')?.click();}};
  addEventListener('keydown',e=>{
    if((e.metaKey||e.ctrlKey)&&e.key==='k'){e.preventDefault();$('search').click();return;}
    if(dialog.open||$('table').hidden||!Object.hasOwn(keys,e.key)||e.target.matches('input,select'))return;
    e.preventDefault();move(keys[e.key]);
  });
  function release(direction){
    held.delete(direction);
    if(direction===input&&solo&&!solo.bytes)input=Array.from(held).at(-1)??0;
  }
  addEventListener('keyup',e=>release(keys[e.key]));
  addEventListener('blur',()=>{input=0;held.clear();});
  for(const b of document.querySelectorAll('[data-move]')){
    b.onclick=()=>{if(!solo||solo.bytes)move(+b.dataset.move);};
    b.onpointerdown=e=>{if(solo&&!solo.bytes){b.setPointerCapture(e.pointerId);move(+b.dataset.move);}};
    b.onlostpointercapture=()=>release(+b.dataset.move);
  }

  function rows(id,data){
    $(id).replaceChildren(...data.map((cells,i)=>{
      const tr=document.createElement('tr');
      tr.append(...cells.map(c=>element(i===0&&id==='players'?'th':'td',c)));
      return tr;
    }));
  }
  function paint(){
    if(!ready||!client.final)return;
    const {final,match,last,shadow,me}=client;
    if(match&&match.id!==activeId&&matchGame()){
      activeId=match.id;selected=matchGame();paused=null;
      app.dispatch(13,selected);renderPage();
    }
    if(match)history=match;
    if(!match&&activeId){
      activeId='';app.dispatch(14);paused=null;
    }
    for(const [digest,release] of releases){
      const id=published(client,release.publisher,release.digest);
      if(!id)continue;
      if(digest===pending){
        if(app.flags&4){app.dispatch(17,id);renderPage();}
        pending=null;$('receipt').textContent='Published as game #'+id;
      }
      releases.delete(digest);saveReleases();
      notify('Game #'+id+' finalized');
    }
    $('dismiss').hidden=!pending||!(app.flags&4);
    if(intent&&client.me&&wallet?.status==='open'&&wallet.grants(client.final).some(g=>g.current&&g.expires>client.height&&g.actions>0)&&app.page===3&&!match){
      app.dispatch(intent===4&&selected?10:intent,intent===4&&selected?selected:0);intent=0;renderPage();
    }
    refreshCatalog();
    resolveShare();
    profile?.refresh();
    const connected=client.connected??(navigator.onLine&&!info.offline);
    $('height').textContent=(connected?'':'Offline · ')+'Block '+client.height;
    $('deploy').disabled=!connected||!!(app.flags&4)||$('digest').textContent==='Build unavailable';
    $('account').textContent=me?.name??'Wallet';
    $('pad').hidden=!(me||solo)||!!observing;
    const picked=catalog.get(selected);
    $('release').hidden=!!match||!!observing||!!solo||!picked||client.wanted;
    if(picked && $('release').dataset.id!==String(selected)){
      $('release').dataset.id=selected;
      $('game-name').textContent=picked.name+' · v'+picked.version;
      $('game-rules').textContent=picked.kind==='cartridge'&&!picked.spec?'Custom code · rules unavailable':picked.rules.join(' ');
      $('game-hash').textContent=hex(picked.digest);
      $('publisher').textContent='Game #'+picked.id+' · '+picked.publisher;
      $('remix').hidden=picked.kind==='cartridge'&&!picked.spec;
      let link='';
      try{link=shareUrl({origin:location.origin,chain:chainId,map:picked.id,digest:hex(picked.digest)});}catch{}
      $('share-url').value=link;
      $('share-url').hidden=true;
      $('copy-link').dataset.url=link;
      $('copy-link').disabled=!link;
    }
    $('back').disabled=!!match||client.wanted;
    $('actions').hidden=!!match||!!observing;
    $('join').hidden=!!shadow||!!solo;
    $('controls').hidden=!me||!!solo;
    $('play').disabled=!connected||client.wanted||!selected;
    $('face').disabled=client.wanted;
    $('leave').hidden=!client.wanted;
    $('again').hidden=!solo;
    $('roster').hidden=!!solo;
    const log=observing??(match||history), snapshot=match?.rollback??last?.rollback;
    const tick=solo?.view.tick??match?.shown.tick??log?.ticks.length;
    $('inspector').hidden=tick===undefined;
    $('tick').min=solo?.sim?.first??0;
    $('tick').max=tick??0;
    $('tick').value=paused?.tick??tick??0;
    $('moment').textContent=(paused?'Paused · ':'')+'Tick '+$('tick').value+' / '+(tick??0);
    rows('metrics',solo||observing||!snapshot?[]:[['Confirmed',snapshot.confirmed],['Predicted',snapshot.predicted],
      ['Rollbacks',snapshot.rollbacks],['Replayed ticks',snapshot.replayed],['Max depth',snapshot.maxDepth],['Dropped packets',snapshot.networkDropped]]);
    const v=paused??solo?.view??observing?.view;
    const score=v?.player?[v.score,v.totalCoins]:v?.scores??v?.pawns?.map(p=>p.gems);
    $('mode').textContent=solo?.name??(observing?'Spectating':match?describe(engine,match.map).name:catalog.get(selected)?.name??'Lobby');
    const text=solo||observing
      ? (solo?'Practice':observing.incomplete?'Incomplete replay':'Spectating')+' · '+(v.player?score.join('/')+' coins':score.join(' – '))+(v.finished?' · Finished':'')
      :match
        ?match.frozen?'Match stopped · '+match.frozen:
        `Tick ${match.view.tick} of 64. You ${match.view.pawns[match.seat].gems}, opponent ${match.view.pawns[1-match.seat].gems}.`
      :client.wanted?client.refused?'Opening refused · '+client.refused:'Waiting for an opponent.'
      :last?`Last match ${last.outcome}. You ${last.gems[last.seat]}, opponent ${last.gems[1-last.seat]}.`
      :me?'Use arrow keys or WASD to move.':shadow?'Joining…':'Choose a name to join the lobby.';
    const status=match&&client.refused?text+' · Input refused · '+client.refused:text;
    if($('status').textContent!==status)$('status').textContent=status;
    document.body.dataset.phase=solo?'practice':observing?'watch':match?'match':client.wanted?'queue':last?last.outcome:me?'lobby':'new';
    rows('players',[['Name','Points','Wins','Games'],...final.players.filter(p=>!p.hub).map(p=>[p.name,p.points,p.wins,p.games])]);
    rows('hub',final.players.filter(p=>p.hub).flatMap(p=>[['Operator',p.name],['Bond',p.hub.bond],['Settled',p.hub.settled],['Expired',p.hub.expired],['Faults',p.hub.faults]]));
    const stateRoot=hex(engine.roots(client.raw.final).state);
    rows('chain',[['Verified from',client.verifiedFrom ? 'Checkpoint '+client.verifiedFrom : 'Genesis'],['Final height',client.height],['Tip height',client.raw.tipHeight],['Pending',client.raw.pool],['State',stateRoot.slice(0,16)]]);
    document.body.dataset.state=stateRoot;
  }
  /** An avatar is 32 bytes, one bit per pixel of a mirrored 8x8 face in one color. */
  function sprite(player) {
    if (!player.avatar) return null;
    const id = hex(player.avatar.slice(8));
    if (!local.sprites.has(id)) { local.sprites.set(id, null); client.content(player.avatar).then((b) => local.sprites.set(id, b)); }
    return local.sprites.get(id); // Null draws the plain tile: missing or false bytes change nothing else.
  }

  const color = (key) => `hsl(${(key[0] * 256 + key[1]) % 360} 65% 60%)`;


  /** Eases toward the latest state, so 10 ticks a second look smooth. */
  function ease(id, to) {
    const p = local.seen.get(id) ?? { ...to };
    p.x += (to.x - p.x) * 0.3; p.y += (to.y - p.y) * 0.3;
    local.seen.set(id, p);
    return p;
  }

  function drawLobby() {
    const size = 20;
    ctx.fillStyle = '#1d2431';
    for (let y = 0; y < 32; y++) for (let x = y % 2; x < 32; x += 2) ctx.fillRect(x * size, y * size, size, size);
    ctx.font = '12px system-ui'; ctx.textAlign = 'center';
    for (const p of client.predicted?.players ?? []) {
      const { x, y } = ease(p.entity, p), face = sprite(p);
      ctx.fillStyle = color(face ?? p.key);
      if (face) for (let i = 0; i < 32; i++) { if (face[i] & 1) for (const c of [i % 4, 7 - (i % 4)]) ctx.fillRect(x * size + c * 2.5, y * size + (i >> 2) * 2.5, 2.5, 2.5); }
      else ctx.fillRect(x * size + 3, y * size + 3, size - 6, size - 6);
      const label = p.hub ? `${p.name} (hub)` : p.name;
      const pad = ctx.measureText(label).width / 2 + 2;
      ctx.fillStyle = '#d8dee9';
      ctx.fillText(label, Math.max(pad, Math.min(640-pad, x*size+10)), y < 1 ? y*size+34 : y*size-4);
    }
  }

  let next=0;
  function draw(now){
    if(!$('table').hidden){
      if(solo&&!paused&&!solo.view.finished&&now>=next){
        next=now+(solo.bytes?150:1000/60);
        if(solo.bytes){
          solo.inputs.push([input,suggest(engine,solo.bytes,solo.inputs,1)]);input=0;
          solo.view=practice(engine,solo.bytes,solo.inputs);
        }else if(solo.steps){
          const action=held.has(1)&&held.has(3)?5:held.has(1)&&held.has(4)?6:input;
          solo.view=solo.sim.step(action);
        }else{
          solo.view=solo.sim.step(input);
        }
        if(solo.bytes||solo.view.tick%4===0||solo.view.finished)paint();
      }
      const m=client.match;
      const view=paused??solo?.view??observing?.view??m?.shown;
      if(view?.player)platform(board,view);
      else if(view?.paddles)court(board,view);
      else if(view)arena(board,view,m?.seat??history?.seat??0,paused||!m?undefined:(i,p)=>ease(m.id+i,p));
      else drawLobby();
    }
    requestAnimationFrame(draw);
  }
  requestAnimationFrame(draw);
  if(autoplay){
    let walked=false;
    setInterval(()=>{
      if(!client.shadow)return flow(()=>client.join(hash.get('auto')));
      if(!client.me)return;
      if(client.match)return bot(client);
      if(!walked){walked=true;flow(()=>client.walk(client.shadow.x?3:4));$('face').click();return;}
      if(!client.wanted&&!client.last&&client.final.maps.length)flow(()=>client.queue());
    },60);
  }
}
