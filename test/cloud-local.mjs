// Reboot the entire Workers runtime after the first ticks. Never uses a remote binding.
import { fork, spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import tls from 'node:tls';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { until } from './harness.mjs';
import { start } from '../tools/workerd.mjs';

const origin='http://localhost:24696';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'worldchain-runtime-'));
const env={PATH:process.env.PATH,HOME:process.env.HOME,WRANGLER_SEND_METRICS:'false'};
// Set WRANGLER_CLI to run the same checks on Wrangler's bundle of the Worker.
const wrangler=process.env.WRANGLER_CLI;
let server, output='', game, restarts=0;
const secureOrigin=origin.replace('http:', 'https:');
const run = async (mode='local', headers={}, secrets={}) => {
  const invite=mode==='invite';
  const tls=invite&&{key:path.join(dir,'server.key'),cert:path.join(dir,'server.pem')};
  const config=invite?['--local-protocol','https','--https-key-path',tls.key,'--https-cert-path',tls.cert,'--env-file',path.join(dir,'play.env')]:
    mode==='local'?['--var','LOCAL:true']:[];
  const args=['dev','--local','--port','24696','--ip','127.0.0.1',...config,'--persist-to',dir,'--show-interactive-dev-session=false'];
  const child=server=wrangler?spawn(process.execPath,[wrangler,...args],{env}):
    start({port:24696,state:dir,local:mode==='local',tls,env:{...env,...secrets},stdio:'pipe'});
  child.on('error',error=>{output+=error.message;});
  for (const s of [child.stdout,child.stderr]) s.on('data',chunk=>{output=(output+chunk).slice(-4000);});
  return until('local Cloudflare runtime',async()=>{
    if(child.exitCode!==null||child.signalCode)throw Error('Worker exited');
    const res=await fetch((invite?secureOrigin:origin)+'/health',{headers,signal:AbortSignal.timeout(4000)}).catch(()=>null);
    if (mode==='locked') return res && res.status===401;
    return res?.ok && await res.json();
  },30000);
};
const stop=async()=>{
  if(!server?.pid||server.exitCode!==null||server.signalCode)return;
  const end=once(server,'exit');
  server.kill(wrangler?'SIGTERM':'SIGKILL');
  await end;
};
try {
  execFileSync(process.execPath,['cloud/stage.mjs'],{stdio:'inherit'});
  await run('locked');
  for (const path of ['/','/world.wasm','/info','/v/0/view']) {
    const r=await fetch(origin+path,{redirect:'error'});
    assert.equal(r.status,401);
  }
  await stop();
  console.log('Invitation required for the arcade, engine, hub and validators');
  // Exercise the hosted invitation path with a one-use local certificate.
  // The temporary CA is trusted only by this test process.
  execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1',
    '-nodes','-days','1','-keyout','server.key','-out','server.pem','-subj','/CN=localhost',
    '-addext','subjectAltName=DNS:localhost'],{cwd:dir,stdio:'pipe'});
  const trust=tls.getCACertificates('default');
  tls.setDefaultCACertificates([...trust,fs.readFileSync(path.join(dir,'server.pem'),'utf8')]);
  const password=randomBytes(24).toString('hex');
  fs.writeFileSync(path.join(dir,'play.env'),'PLAYTEST_PASSWORD='+password+'\n',{mode:0o600});
  const basic=value=>({authorization:'Basic '+Buffer.from('player:'+value).toString('base64')});
  const authorized=await run('invite',basic(password),{PLAYTEST_PASSWORD:password});
  for (const endpoint of ['/','/world.wasm','/info','/v/0/view']) {
    for(const [headers,status] of [[{},401],[basic('wrong'),401],[basic(password),200]]) {
      const r=await fetch(secureOrigin+endpoint,{headers,redirect:'error'});
      assert.equal(r.status,status,endpoint);
      await r.body?.cancel();
    }
  }
  await stop();
  tls.setDefaultCACertificates(trust);
  console.log('Verified HTTPS invitation with a local certificate');
  const initial=await run();
  assert.equal(initial.chain,authorized.chain);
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
