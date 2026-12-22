import { createServer } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, existsSync, readFileSync, openSync, writeFileSync, fsyncSync, closeSync, renameSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { engine, hex, view } from './engine.mjs'

const file = name => readFileSync(new URL(name,import.meta.url))
const sprite = Uint8Array.of(0x18,0x3c,0x7e,0xdb,0xff,0x3c,0x66,0xc3)
const hash = b => createHash('sha256').update(b).digest()

// Write before sending. A crash before rename can only leave a .tmp file.
// Each directory belongs to one authority process.
function journal(dir) {
  mkdirSync(dir,{recursive:true,mode:0o700})
  const path = name => join(dir,name)
  return {
    read(name) { return existsSync(path(name)) ? readFileSync(path(name)) : null },
    write(name,bytes) {
      const tmp = path(name+'.tmp')
      const fd = openSync(tmp,'w',0o600)
      try { writeFileSync(fd,bytes); fsyncSync(fd) } finally { closeSync(fd) }
      renameSync(tmp,path(name))
      const parent = openSync(dir,'r')
      try { fsyncSync(parent) } finally { closeSync(parent) }
    }
  }
}

export function start({dir='.world',port=7411,tickMs=3000,hub=true}={}) {
  const db = journal(dir)
  const wasm = file('world.wasm')
  const pinned = db.read('genesis')
  if(pinned && !hash(wasm).equals(pinned.subarray(32,64))) throw Error('Engine differs from genesis')
  const e = engine(wasm)
  const seed = db.read('authority') ?? randomBytes(32)
  if(!db.read('authority')) db.write('authority',seed)
  const manifest = pinned ?? Buffer.concat([e.publicKey(seed),hash(wasm),hash(sprite),randomBytes(32)])
  if(!pinned) db.write('genesis',manifest)
  if(!manifest.subarray(0,32).equals(e.publicKey(seed))) throw Error('Authority does not match genesis')
  let state = e.genesis(manifest)
  const blocks = []
  for(const name of readdirSync(dir).filter(n=>n.endsWith('.block')).sort()) {
    const block = db.read(name)
    state = e.follow(state,block)
    if(name !== blockName(view(state).height)) throw Error('Non-contiguous journal')
    blocks.push(hex(block))
  }
  let stopped = false
  function blockName(height) { return String(height).padStart(10,'0')+'.block' }
  function commit(tx) {
    if(stopped) throw Error('Writer stopped')
    const block = e.propose(state,tx,seed)
    const next = e.follow(state,block)
    try { db.write(blockName(view(next).height),block) }
    catch (err) { stopped=true; throw err }
    blocks.push(hex(block))
    state=next
    return block
  }
  const timer = tickMs && setInterval(()=>{
    if(!stopped && view(state).tables.some(t=>t.deadline)) commit([0])
  },tickMs)
  const files = {
    '/':['text/html; charset=utf-8','index.html'],
    '/client.mjs':['text/javascript','client.mjs'],
    '/engine.mjs':['text/javascript','engine.mjs'],
    '/world.wasm':['application/wasm','world.wasm']
  }
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost')
    function send(data,status=200,type='application/octet-stream'){
      res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'})
      res.end(data)
    }
    try {
      if(req.method==='GET') {
        const resource = files[url.pathname]
        if(resource) return send(file(resource[1]),200,resource[0])
        if(url.pathname==='/genesis') return send(manifest)
        if(url.pathname==='/sprite' && hub) return send(sprite)
        if(url.pathname==='/blocks') {
          const from = Number(url.searchParams.get('from'))
          return send(JSON.stringify(blocks.slice(from)),200,'application/json')
        }
      }
      const chunks=[]
      let size=0
      for await(const chunk of req) {
        size+=chunk.length
        if(size>1024) return send('Too large',413)
        chunks.push(chunk)
      }
      const data=Buffer.concat(chunks)
      if(req.method==='POST' && url.pathname==='/tx') return send(commit(data))
      const match=/^\/hub\/(\d)$/.exec(url.pathname)
      if(hub && match) {
        const first=e.cursor(state, Number(match[1]))
        const name=hex(first)+'.log'
        const prior=db.read(name) ?? first
        const next=e.sync(state,prior,req.method==='POST' ? data : first)
        if(next.length>prior.length) db.write(name,next)
        return send(next)
      }
      send('Not found',404)
    } catch(err) {
      if(typeof err.code==='number') return send(err.message,409,'text/plain')
      console.error('I/O or engine failure',err.name,err.code)
      send('Unavailable',503,'text/plain')
    }
  })
  server.on('close',()=>clearInterval(timer))
  server.listen(port,'127.0.0.1')
  return {server,head:()=>view(state).head,setHub:enabled=>{hub=enabled}}
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const {server}=start({dir:process.env.WORLD_DIR,port:Number(process.env.PORT ?? 7411)})
  server.on('listening',()=>console.log('Worldchain · http://127.0.0.1:'+server.address().port+'/?seat=0'))
}
