// Bindings only. The source of transaction, channel and block decisions is wc_step.
export const hex = bytes => Array.from(bytes, n => n.toString(16).padStart(2,'0')).join('')
export const unhex = text => Uint8Array.fromHex(text)
export const bytes = (...items) => Uint8Array.from(items.flatMap(x => Array.from(x)))
export const errors = {
  1:'Bad encoding', 2:'Short output buffer', 3:'Bad signature', 4:'Seat unavailable',
  5:'Table closed', 6:'Stale request', 7:'Illegal move', 8:'Wrong player',
  9:'Conflicting histories', 10:'Unfinished game', 11:'Height exhausted',
  12:'Wrong parent or network', 13:'Wrong block commitment', 14:'Forbidden write',
  15:'Sprite integrity check failed'
}
export function engine(wasm) {
  const module = new WebAssembly.Module(wasm)
  if (WebAssembly.Module.imports(module).length) throw Error('Unexpected WASM import')
  function call(op, a = [], b = [], c = []) {
    const e = new WebAssembly.Instance(module).exports
    e.__wasm_call_ctors?.()
    const p = e.blood_alloc(4096,16) >>> 0
    if (!p) throw Error('Allocation failed')
    try {
      for (const [i, data] of [a,b,c].entries()) {
        if (data.length > 1024) throw RangeError('Input over 1024 bytes')
        new Uint8Array(e.memory.buffer, p+i*1024, data.length).set(data)
      }
      const n = e.wc_step(op,p,a.length,p+1024,b.length,p+2048,c.length,p+3072,1024)
      if(n<0) throw Object.assign(Error(errors[-n] ?? 'Rejected'),{code:n})
      return new Uint8Array(e.memory.buffer,p+3072,n).slice()
    } finally { e.blood_free(p,4096) }
  }
  return {
    genesis: manifest => call(0,manifest),
    action: (s,seed,action,seat,value=0) => call(1,s,[action,seat,value],seed),
    play: (s,log,seed,cell) => call(2,s,log,bytes(seed,[cell])),
    board: (s,log) => call(3,s,log),
    settlement: (s,log) => call(4,s,log),
    propose: (s,tx,seed) => call(5,s,tx,seed),
    follow: (s,block) => call(6,s,block),
    root: s => call(7,s),
    sprite: (s,data) => call(8,s,data),
    publicKey: seed => call(9,seed),
    digest: data => call(10,data),
    verify: (pk,msg,sig) => call(11,pk,msg,sig),
    cursor: (s,table) => call(12,s,[table]),
    sync: (s,local,remote) => call(13,s,local,remote)
  }
}

// Display adapter for the fixed columns in src/ecs.blood.
export function view(s) {
  const v = new DataView(s.buffer,s.byteOffset,s.length)
  const word = at => v.getUint32(at,true)
  return {
    height:word(96), head:hex(s.slice(64,96)), chain:hex(s.slice(0,32)),
    players:Array.from({length:8},(_,i)=>({
      key:hex(s.slice(132+32*i,164+32*i)),score:word(388+i*4),
      nonce:word(420+i*4), ready:s[452+i], position:s[460+i]
    })),
    tables:Array.from({length:4},(_,i)=>({
      id:hex(s.slice(468+32*i,500+32*i)),deadline:word(596+4*i),result:s[612+i]
    }))
  }
}
