#!/usr/bin/env node
// Files, terminal and HTTP only. Compilation and every simulation tick use
// the exact same Blood module that runs in the browser and on validators.
import fs from 'node:fs';
import { Engine, b64, hex, same } from '../web/world.mjs';
import { build, check, describe, practice, suggest, templates } from '../web/studio.mjs';

const [action,source,arg,pin]=process.argv.slice(2);
const usage=`worldchain new game.json [template-number]
worldchain build game.json [game.wasm]
worldchain test game.json|game.wasm
worldchain dev [directory]
worldchain deploy game.wasm http://localhost:7100 <chain-id>`;

function read(engine,file){
  if(file.endsWith('.wasm')){
    const bytes=new Uint8Array(fs.readFileSync(file));
    describe(engine,bytes);
    return bytes;
  }
  const spec=JSON.parse(fs.readFileSync(file,'utf8'));
  const errors=check(engine,spec);
  for(const p of errors)console.error(p.text);
  if(errors.some(p=>p.fatal))throw Error('Invalid game');
  return build(engine,spec);
}
async function run(){
  if(action==='dev'){process.argv.splice(2,1);await import('./demo.mjs');return;}
  if(!source||!['new','build','test','deploy'].includes(action))throw Error(usage);
  const engine=new Engine(new WebAssembly.Module(fs.readFileSync(new URL('../world.wasm',import.meta.url))));
  if(action==='new'){
    const bytes=templates(engine)[Number(arg??1)-1];
    if(!bytes)throw Error('No such template');
    const {spec}=describe(engine,bytes);
    fs.writeFileSync(source,JSON.stringify(spec,null,2)+'\n',{flag:'wx'});
    console.log(source);
    return;
  }
  const bytes=read(engine,source);
  const digest=hex(engine.contentDigest(bytes));
  if(action==='build'){
    const dest=arg??source.replace(/\.json$/i,'')+'.wasm';
    if(!dest.endsWith('.wasm')||fs.existsSync(dest)&&fs.realpathSync(dest)===fs.realpathSync(source))throw Error('Choose a separate .wasm output');
    fs.writeFileSync(dest,bytes);
    console.log(dest,bytes.length,'bytes',digest);
  }else if(action==='test'){
    const inputs=[];
    for(let i=0;i<64;i++)inputs.push([0,1].map(seat=>suggest(engine,bytes,inputs,seat)));
    const a=practice(engine,bytes,inputs);
    const b=practice(engine,bytes,inputs);
    if(a.tick!==64||!a.finished||!same(a.root,b.root))throw Error('Replay disagrees');
    console.log(a.tick,'ticks',a.pawns.map(p=>p.gems).join('–'),hex(a.root));
  }else{
    if(!/^[a-f0-9]{64}$/.test(pin??''))throw Error(usage);
    const url=new URL(arg);
    if(url.username||url.password||!(url.protocol==='https:'||url.protocol==='http:'&&['localhost','127.0.0.1'].includes(url.hostname)))throw Error('Use a trusted HTTPS or local hub');
    const response=await fetch(url.origin+'/genesis',{redirect:'error',signal:AbortSignal.timeout(5000)});
    if(!response.ok)throw Error('Cannot read genesis');
    const genesis=new Uint8Array(await response.arrayBuffer());
    const chain=hex(engine.nodeView(engine.nodeNew(genesis)).chain);
    if(chain!==pin)throw Error('Wrong network');
    await Engine.load(fs.readFileSync(new URL('../world.wasm',import.meta.url)),genesis);
    const hash=new URLSearchParams({chain,game:b64(bytes)});
    console.log('Review this game in your wallet and choose Deploy game. No transaction submitted.');
    console.log('Content',digest);
    console.log(url.origin+'/#'+hash);
  }
}
run().catch(e=>{console.error(e.why??e.message);process.exitCode=1;});
