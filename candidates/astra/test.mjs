import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,createPublicKey,verify,generateKeyPairSync,sign,randomBytes} from 'node:crypto'
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {once} from 'node:events'
import {start} from './server.mjs'
import {engine,unhex,view,hex,bytes} from './engine.mjs'

const wasm=readFileSync('world.wasm')
const e=engine(wasm)
const H=(...parts)=>{const h=createHash('sha256');for(const p of parts)h.update(p);return h.digest()}
const seed=n=>new Uint8Array(32).fill(n)
const auth=seed(1), users=Array.from({length:8},(_,i)=>seed(i+2))
const manifest=bytes(e.publicKey(auth),H(wasm),H(Uint8Array.of(0,1,2,3,4,5,6,7)),seed(11))
const genesis=e.genesis(manifest)
const code=n=>err=>err.code===n
function next(s,tx){return e.follow(s,e.propose(s,tx,auth))}
function action(s,op,i,pos=0){return e.action(s,users[i],op,i,pos)}
function opened(s=genesis,t=0){
  for(const op of [1,2])for(const i of [2*t,2*t+1])s=next(s,action(s,op,i))
  return s
}
function play(s,seq,t=0){
  let log=e.cursor(s,t)
  for(const [i,cell] of seq.entries())log=e.play(s,log,users[2*t+i%2],cell)
  return log
}
const win=[0,3,1,4,2]
const draw=[0,1,2,4,3,5,7,6,8]
const mutate=(b,i)=>{const a=Uint8Array.from(b);a[i]^=1;return a}
function independentlyCheckHeader(s,block,after){
  const spec=[
    [0,3,32,1,0],[96,1,4,1,64],[100,1,32,2,0],[132,8,32,1,2],
    [388,8,4,1,16],[420,8,4,1,14],[452,8,1,1,4],[460,8,1,1,8],
    [468,4,32,1,21],[596,4,4,1,21],[612,4,1,1,21],[0,9,1,3,32],[9,3,1,3,32]
  ]
  const schema=H('wc/schema/1',...spec.map(([start,...rest])=>{
    const b=Buffer.alloc(8);b.writeUInt32LE(start);b.set(rest,4);return b
  }))
  const schedule='wc/1:advance,expire,dispatch,commit|authorize,place,resolve,advance'
  const resource=after.slice(0,100); resource.set(s.slice(64,96),64)
  const root=H('wc/world/1',schema,H('systems',schedule),H('entities',after.slice(132,388)),
    H('components',after.slice(388,468)),H('resources',resource),
    H('sprite',after.slice(100,132)),H('matches',after.slice(468)))
  assert.equal(hex(block.slice(100,132)),hex(root))
  assert.equal(hex(block.slice(68,100)),hex(H('tx',block.slice(196))))
  assert.equal(hex(block.slice(4,36)),view(s).head)
  assert.equal(hex(block.slice(36,68)),view(s).chain)
  assert.equal(Buffer.from(block).readUInt32LE(),view(s).height+1)
  const pk=createPublicKey({key:Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),s.slice(32,64)]),type:'spki',format:'der'})
  assert(verify(null,H('wc/block/1',block.slice(0,132)),pk,block.slice(132,196)))
  assert.equal(view(after).head,hex(H('wc/head/1',block.slice(0,196))))
}

test('WASM imports, SHA-256 and Ed25519 interoperable with Node and RFC 8032 test vector 1',()=>{
  assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(wasm)),[])
  const msg=randomBytes(132)
  assert.equal(hex(e.digest(msg)),hex(H(msg)))
  const {publicKey,privateKey}=generateKeyPairSync('ed25519')
  const pub=publicKey.export({type:'spki',format:'der'}).subarray(-32)
  const sig=sign(null,msg,privateKey)
  e.verify(pub,msg,sig)
  assert.throws(()=>e.verify(pub,msg,mutate(sig,9)),code(-3))
  const pk=unhex('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a')
  e.verify(pk,[],unhex('e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155' +
    '5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b'))
  assert.throws(()=>e.verify(pk,[],[]),code(-3))
})

test('independent observer enforces parent, exact bytes, seat identity and signed post-root',()=>{
  const tx=action(genesis,1,0), block=e.propose(genesis,tx,auth)
  const s=e.follow(genesis,block)
  independentlyCheckHeader(genesis,block,s)
  assert.throws(()=>e.propose(genesis,tx,users[0]),code(-3))
  assert.throws(()=>e.follow(s,block),code(-12))
  assert.throws(()=>e.follow(e.genesis(mutate(manifest,127)),block),code(-12))
  assert.throws(()=>next(s,tx),code(-6))
  assert.throws(()=>next(s,e.action(s,users[0],1,1)),code(-4))
  assert.throws(()=>next(s,e.action(s,users[1],2,0)),code(-8))
  for(let i=0;i<block.length;i++)assert.throws(()=>e.follow(genesis,mutate(block,i)),err=>err.code<0)
  for(let i=0;i<block.length;i++)assert.throws(()=>e.follow(genesis,block.slice(0,i)),err=>err.code<0)
  const moved=next(s,action(s,3,0,63))
  assert.equal(view(moved).players[0].position,63)
  assert.throws(()=>next(s,action(s,3,0,64)),code(-1))
})

test('independent games, active locks, duplicate deliveries, divergent logs and stale channels',()=>{
  const s=opened(opened(),3)
  assert.throws(()=>next(s,action(s,3,0,1)),code(-4))
  const short=play(s,[0]),other=play(s,[1]),full=play(s,win)
  assert.deepEqual(e.sync(s,short,full),full)
  assert.deepEqual(e.sync(s,full,short),full)
  assert.deepEqual(e.sync(s,full,full),full)
  assert.throws(()=>e.sync(s,short,other),code(-9))
  assert.throws(()=>e.play(s,short,users[0],2),code(-8))
  assert.throws(()=>e.play(s,short,users[1],0),code(-7))
  assert.throws(()=>e.settlement(s,short),code(-10))
  assert.throws(()=>e.board(s,bytes(full,short.slice(33))),code(-7))
  assert.throws(()=>next(s,bytes([4],mutate(full,55))),code(-3))
  const settled=next(s,e.settlement(s,full))
  assert.equal(view(settled).players[0].score,1)
  assert.equal(view(settled).tables[3].id,view(s).tables[3].id)
  assert.throws(()=>next(settled,e.settlement(s,full)),code(-5))
  const tied=next(settled,e.settlement(settled,play(settled,draw,3)))
  assert.equal(view(tied).tables[3].result,3)
  assert.equal(view(tied).players[6].score,0)
  let rematch=tied
  for(const i of [0,1])rematch=next(rematch,action(rematch,2,i))
  assert.throws(()=>e.board(rematch,full),code(-6))
})

test('deadline wins ties, cosmetic bytes can disappear',()=>{
  let s=opened()
  const terminal=e.settlement(s,play(s,win))
  const sprite=Uint8Array.of(0,1,2,3,4,5,6,7)
  assert.deepEqual(e.sprite(s,sprite),sprite)
  assert.throws(()=>e.sprite(s,mutate(sprite,1)),code(-15))
  assert.throws(()=>e.sprite(s,[]),code(-15))
  for(let i=0;i<98;i++)s=next(s,[0])
  assert.equal(view(next(s,terminal)).players[0].score,1)
  s=next(s,[0])
  assert.throws(()=>next(s,terminal),code(-5))
  s=next(s,[0])
  assert.equal(view(s).tables[0].result,4)
  assert.equal(view(s).players[0].score,0)
})

test('loopback: two replaying peers, drop relay, restart, settle without relay, recover and reject damaged journal',async()=>{
  const dir=mkdtempSync('./.test-')
  let app,url
  async function launch(hub=true){
    app=start({dir,port:0,tickMs:0,hub})
    await once(app.server,'listening')
    url='http://127.0.0.1:'+app.server.address().port
  }
  async function stop(){ const done=once(app.server,'close');app.server.close();await done }
  const request=async(path,body)=>{
    const r=await fetch(url+path,{method:body?'POST':'GET',body})
    if(!r.ok)throw Error(await r.text())
    return new Uint8Array(await r.arrayBuffer())
  }
  try {
    await launch()
    const wire=await request('/world.wasm'), manifest=await request('/genesis')
    assert.equal(hex(H(wire)),hex(manifest.slice(32,64)))
    for(const path of ['/','/client.mjs','/engine.mjs'])assert((await request(path)).length>100)
    const p=[engine(wire),engine(wire)]
    const peers=p.map(f=>f.genesis(manifest))
    const catchUp=async i=>{
      for(const block of await (await fetch(url+'/blocks?from='+view(peers[i]).height)).json()){
        const b=unhex(block), after=p[i].follow(peers[i],b)
        independentlyCheckHeader(peers[i],b,after)
        peers[i]=after
      }
      assert.equal(view(peers[i]).head,app.head())
    }
    for(const op of [1,2])for(const i of [0,1]){
      await catchUp(i);await request('/tx',p[i].action(peers[i],users[i],op,i))
    }
    await catchUp(0);await catchUp(1)
    p[0].sprite(peers[0],await request('/sprite'))
    const logs=p.map((f,i)=>f.cursor(peers[i],0))
    for(const [j,cell] of win.entries()){
      const i=j%2
      logs[i]=p[i].sync(peers[i],logs[i],await request('/hub/0'))
      logs[i]=p[i].play(peers[i],logs[i],users[i],cell)
      if(j===win.length-1){app.setHub(false);break}
      assert.deepEqual(await request('/hub/0',logs[i]),logs[i])
      assert.deepEqual(await request('/hub/0',logs[i]),logs[i])
      if(j===1){
        await stop();await launch()
        assert.deepEqual(await request('/hub/0'),logs[i])
        await assert.rejects(()=>request('/hub/0',play(peers[0],[8])),/Conflicting/)
      }
    }
    await assert.rejects(()=>request('/hub/0',logs[0]),/Not found/)
    await request('/tx',p[0].settlement(peers[0],logs[0]))
    await catchUp(0);await catchUp(1)
    assert.equal(view(peers[1]).players[0].score,1)
    const head=app.head()
    await stop()
    writeFileSync(dir+'/0000000006.block.tmp',Buffer.of(1))
    await launch(false);assert.equal(app.head(),head);await stop()
    const name=dir+'/0000000005.block'
    writeFileSync(name,mutate(readFileSync(name),150))
    assert.throws(()=>start({dir,port:0}),code(-3))
  }finally{
    if(app?.server.listening)await stop()
    rmSync(dir,{recursive:true,force:true})
  }
})

test('native Blood and WASM agree on complete deterministic transcript',()=>{
  const s=opened(e.genesis(bytes(e.publicKey(auth),new Uint8Array(96))))
  const settled=next(s,e.settlement(s,play(s,win)))
  assert.equal(view(settled).head,'65c3c4ca7e2379ce92e7419253b25a878b87b53251252353c8b997517d788c21')
  assert.equal(hex(e.root(settled)),'b79b3713491230b4212100e11a7e7c857f0f4b2707d1f603f6f46e207aad3a03')
})

test('all eight seats score independently in one shared lobby',()=>{
  let s=genesis
  for(let t=0;t<4;t++)s=opened(s,t)
  const wins=[0,3,1,4,8,5]
  for(let t=3;t>=0;t--)s=next(s,e.settlement(s,play(s,t%2 ? wins : win,t)))
  assert.deepEqual(view(s).players.map(p=>p.score),[1,0,0,1,1,0,0,1])
})
