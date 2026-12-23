// Reboot the entire Workers runtime after the first ticks. Never uses a remote binding.
import { fork, spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { until } from './harness.mjs';

const origin='http://localhost:24696';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'worldchain-runtime-'));
const env={PATH:process.env.PATH,HOME:process.env.HOME,WRANGLER_SEND_METRICS:'false'};
let server, output='', game, restarts=0;
const run = async (unlock=true) => {
  const args=['dev','--local','--port','24696','--ip','127.0.0.1',...(unlock?['--var','LOCAL:true']:[]),'--persist-to',dir,'--show-interactive-dev-session=false'];
  const child=server=process.env.WRANGLER_CLI?
    spawn(process.execPath,[process.env.WRANGLER_CLI,...args],{env}):spawn('wrangler',args,{env});
  child.on('error',error=>{output+=error.message;});
  for (const s of [child.stdout,child.stderr]) s.on('data',chunk=>{output=(output+chunk).slice(-4000);});
  return until('local Cloudflare runtime',async()=>{
    if(child.exitCode!==null||child.signalCode)throw Error('Worker exited');
    const res=await fetch(origin+'/health',{signal:AbortSignal.timeout(4000)}).catch(()=>null);
    if (!unlock) return res && res.status===401;
    return res?.ok && await res.json();
  },30000);
};
const stop=async()=>{
  if(!server?.pid||server.exitCode!==null||server.signalCode)return;
  const end=once(server,'exit');
  server.kill('SIGTERM');
  await end;
};
try {
  execFileSync(process.execPath,['cloud/stage.mjs'],{stdio:'inherit'});
  await run(false);
  for (const path of ['/','/world.wasm','/info','/v/0/view']) {
    const r=await fetch(origin+path,{redirect:'error'});
    assert.equal(r.status,401);
  }
  await stop();
  console.log('Invitation required for the arcade, engine, hub and validators');
  const initial=await run();
  const get=path=>fetch(origin+path,{redirect:'error'});
  assert.equal((await get('/v/1/health')).status,200);
  assert.equal((await fetch(origin+'/v/0/msg',{method:'POST',body:new Uint8Array([2])})).status,403);
  assert.equal((await fetch(origin+'/queue',{method:'POST',headers:{origin:'https://other.example'}})).status,403);
  assert.equal((await get('/private.seed')).status,404);
  game=fork(new URL('./cloud-play.mjs',import.meta.url),[origin+'/#chain='+initial.chain],
    {env:{...env,CHROME_CHANNEL:process.env.CHROME_CHANNEL??''}});
  const ended=once(game,'exit');
  const message=await Promise.race([once(game,'message'),ended]);
  assert.equal(message[0],'restart');
  const before=await (await get('/health')).json();
  await stop();
  const after=await run();
  assert.equal(after.chain,initial.chain);
  assert.ok(after.height>=before.height);
  restarts++;
  console.log('Restored Cloudflare state at height',after.height);
  assert.equal((await ended)[0],0);
  assert.equal(restarts,1);
} catch(error) {
  console.error(output);
  throw error;
} finally {
  if(game && game.exitCode===null)game.kill();
  await stop();
  fs.rmSync(dir,{recursive:true,force:true});
}
