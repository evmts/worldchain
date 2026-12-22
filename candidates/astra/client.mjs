import {engine,view,hex,unhex} from './engine.mjs'
const $ = id => document.getElementById(id)
const seat=Number(new URL(location.href).searchParams.get('seat') ?? 0)
const table=Math.floor(seat/2)
const symbols=['','×','○']
const outcome=['','× wins','○ wins','Draw','Expired']
const buttons=Array.from({length:9},(_,i)=>{
  const b=document.createElement('button')
  b.id='cell-'+i
  b.type='button'
  b.className='cell'
  b.disabled=true
  b.setAttribute('aria-label','Cell '+(i+1))
  b.onclick=()=>act(()=>play(i))
  $('board').append(b)
  return b
})
let e,s,seed,log,store,online=false,busy=false,frozen=false
const persistent=(k,initial)=>{
  const text=localStorage.getItem(k)
  if(text!==null)return unhex(text)
  localStorage.setItem(k,hex(initial))
  return initial
}
async function request(path,data) {
  const res=await fetch(path,{method:data?'POST':'GET',body:data,signal:AbortSignal.timeout(4000)})
  if(!res.ok)throw Error(await res.text())
  return new Uint8Array(await res.arrayBuffer())
}
function paintSprite(data){
  const ctx=$('sprite').getContext('2d')
  ctx.fillStyle='#adffc1'
  for(let y=0;y<8;y++)for(let x=0;x<8;x++) if(data[y]&(1<<x))ctx.fillRect(x,y,1,1)
}
function save(next){
  localStorage.setItem(store,hex(next))
  log=next
}
function render(){
  const w=view(s), mine=w.players[seat], t=w.tables[table]
  const me=mine.key===hex(e.publicKey(seed))
  const g=log?e.board(s,log):null
  $('stamp').textContent='Block '+w.height+' · '+w.head.slice(0,8)
  $('head').textContent='Chain '+w.chain.slice(0,10)+' · '+(g?(online?'Hub synced':'Local copy'):'Lobby')
  $('channel').textContent=g?'Move '+g[11]+' / 9':'Seat '+(seat+1)+' · '+symbols[1+seat%2]
  $('roster').replaceChildren(...w.players.map((p,i)=>{
    const a=document.createElement('a')
    a.href='/?seat='+i
    a.className='row'+(i===seat?' me':'')
    const mark=symbols[1+i%2]
    const status=w.tables[Math.floor(i/2)].deadline?'Playing':p.ready?'Ready':p.nonce?'Joined':'Open'
    a.innerHTML='<b>'+(i+1)+' '+mark+'</b><code>'+(p.nonce?p.key.slice(0,6):'······')+'</code><span>'+status+'</span><em>'+p.score+'</em>'
    return a
  }))
  for(const [i,button] of buttons.entries()){
    const mark=g?.[i] ?? 0
    button.textContent=symbols[mark]
    button.dataset.mark=mark
    button.disabled=busy||frozen||!me||!g||!!mark||g[9]!==1+seat%2
  }
  let label='',status='',run
  if(frozen)status='Conflicting histories'
  else if(!mine.nonce){status='Seat '+(seat+1)+' · '+symbols[1+seat%2]; label='Join'; run=()=>submit(e.action(s,seed,1,seat))}
  else if(!me)status='Seat taken'
  else if(g){
    status=g[10]?outcome[g[10]]:g[9]===1+seat%2?'Your turn':'Opponent’s turn'
    if(g[10]) {label='Settle';run=()=>submit(e.settlement(s,log))}
  }else if(mine.ready)status='Waiting for opponent'
  else {status=outcome[t.result]||'Joined';label='Ready';run=()=>submit(e.action(s,seed,2,seat))}
  $('turn').textContent=status
  $('action').hidden=!label
  $('action').disabled=busy
  $('action').textContent=label
  $('action').onclick=()=>act(run)
}
async function submit(tx){await request('/tx',tx)}
function play(cell){
  save(e.play(s,log,seed,cell))
  online=false
  render()
}
async function sync(){
  const from=view(s).height
  const res=await fetch('/blocks?from='+from,{signal:AbortSignal.timeout(4000)})
  for(const block of await res.json())s=e.follow(s,unhex(block))
  const row=view(s).tables[table]
  if(!row.deadline){log=null;frozen=false;return}
  const first=e.cursor(s,table)
  store='log:'+hex(first)
  log=persistent(store,first)
  e.board(s,log)
  if(frozen)return
  try {
    const remote=await request('/hub/'+table,log)
    const accepted=e.sync(s,log,remote)
    online=true
    if(accepted.length!==log.length)save(accepted)
  } catch(err){
    online=false
    if(err.code===-9||err.message==='Conflicting histories'){
      frozen=true
      throw err
    }
  }
}
async function act(fn){
  if(busy)return
  busy=true
  try {
    if(fn){$('error').textContent='';await fn()}
    await sync()
  }catch(err){$('error').textContent=err.message}
  finally{busy=false;render()}
}
async function start(){
  if(!Number.isInteger(seat)||seat<0||seat>=8)throw Error('Unknown seat')
  const [manifest,wasm]=await Promise.all([request('/genesis'),request('/world.wasm')])
  const pin=hex(manifest)
  if(localStorage.getItem('genesis') && localStorage.getItem('genesis')!==pin)throw Error('Unexpected genesis')
  if(hex(new Uint8Array(await crypto.subtle.digest('SHA-256',wasm)))!==hex(manifest.slice(32,64)))throw Error('Engine integrity failure')
  e=engine(wasm)
  s=e.genesis(manifest)
  localStorage.setItem('genesis',pin)
  seed=persistent('seat:'+view(s).chain+':'+seat,crypto.getRandomValues(new Uint8Array(32)))
  $('peer').href='/?seat='+(seat^1)
  $('table').textContent='TABLE 0'+(table+1)
  try{paintSprite(e.sprite(s,await request('/sprite')))}
  catch{paintSprite([0,60,126,102,102,126,60,0])}
  await act()
  setInterval(()=>act(),750)
}
start().catch(err=>{$('error').textContent=err.message})
