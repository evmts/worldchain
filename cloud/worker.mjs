// One Worker entry point. Four voting Durable Objects and one non-voting hub.
// The public endpoint accepts player traffic only. Consensus uses private RPC.
import { DurableObject } from 'cloudflare:workers';
import { createHash } from 'node:crypto';
import { authorized } from './access.mjs';
import module from '../world.wasm';
import build from '../.cloud/build.mjs';
import { DEFAULT_MAP, DEFAULT_EPOCH_MS as epochMs } from '../host/defaults.mjs';
import { Engine, hex, unhex, makeGenesis, parseGenesis, Msg, Refused, frames, MAX_CHECKPOINT } from '../web/world.mjs';
import { Runtime } from '../web/runtime.mjs';
import { StoredNode } from './state.mjs';
import { makeOperator, route } from './operator.mjs';

const voters = [0,1,2,3], HUB = 4;
const hints = ['wnam','enam','weur','apac','enam'];
const slot = (env,i) => env.NETWORK + ':' + i;
const peer = (env,i) => env.NODES.get(env.NODES.idFromName(slot(env,i)), { locationHint:hints[i] });
const binary = bytes => new Response(bytes,{headers:{'content-type':'application/octet-stream'}});
const failure = (status,reason) => new Response(reason,{status});
const paths = voters.map(i => '/v/'+i);

async function writeAlarm(replica, alarm) {
  try {
    await replica.ctx.storage.setAlarm(alarm.due);
  } catch {
    replica.alarmFailures=(replica.alarmFailures??0)+1;
    // A faster alarm may have replaced this one while storage was pending.
    if (replica.scheduled===alarm) replica.scheduled=null;
  }
}

export class Replica extends DurableObject {
  constructor(ctx,env) {
    super(ctx,env);
    this.role = [...voters,HUB].find(i => env.NODES.idFromName(slot(env,i)).equals(ctx.id));
    if (this.role === undefined) throw Error('Unknown node');
    this.engine = new Engine(module);
    const sql = ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS signer(id INTEGER PRIMARY KEY, seed BLOB NOT NULL, genesis BLOB)');
    const [record] = sql.exec('SELECT seed,genesis FROM signer WHERE id=1');
    if (record) {
      this.seed = new Uint8Array(record.seed);
      if (record.genesis) this.genesis = new Uint8Array(record.genesis);
    } else {
      const [old] = sql.exec("SELECT name FROM sqlite_master WHERE name='identity'");
      if (old) throw Error('Signing state lost');
      this.seed = crypto.getRandomValues(new Uint8Array(32));
      sql.exec('INSERT INTO signer(id,seed) VALUES(1,?)',this.seed.buffer);
    }
    this.publicKey = this.engine.public(this.seed);
    this.inFlight=0;
  }

  key() { return this.publicKey; }

  async initialize() {
    const { engine, env, ctx, role, seed } = this;
    if (!this.genesis) {
      // No calls back into a blocked constructor. Only public keys cross the boundary.
      const keys = await Promise.all([...voters,HUB].map(i => i===role ? this.publicKey : peer(env,i).key()));
      this.genesis = makeGenesis({ name:env.NETWORK, epochMs, validators:keys.slice(0,4),
        artifact:unhex(build.artifact), registry:createHash('sha256').update('wc/registry\0').update(engine.call(1)).digest(),
        grants:[{key:keys[HUB],name:'hub',credits:10000}] });
      ctx.storage.sql.exec('UPDATE signer SET genesis=? WHERE id=1',this.genesis.slice().buffer);
    }
    const genesis = this.genesis;
    const pinned = parseGenesis(genesis);
    if (hex(pinned.artifact)!==build.artifact || hex(role===HUB?pinned.grants[0].key:pinned.validators[role])!==hex(this.publicKey))
      throw Error('Engine or signer changed. Explicit migration required');
    const node = this.node = new StoredNode({storage:ctx.storage,engine,genesis,...(role===HUB?{}:{me:role,seed})});
    const peers = paths.filter((_,i)=>i!==role);
    if (role===HUB) this.operator = makeOperator({engine,genesis,seed,node,peers,map:DEFAULT_MAP,shell:build.shell,storage:ctx.storage,tickMs:100,bond:5000});
    this.runtime = this.operator?.runtime ?? new Runtime({node,epochMs,peers});
    this.runtime.deliver = (url,msg) => {
      const i=paths.indexOf(url);
      // A recovering observer repeats queued transactions before asking for
      // history. Always retain RPC capacity for the replies that drain them.
      const limit=msg[0]===Msg.TX?32:msg[0]===Msg.STATUS?48:44;
      if (i<0 || this.inFlight>=limit) { this.throttled=(this.throttled??0)+1; return; }
      this.inFlight++;
      ctx.waitUntil(peer(env,i).exchange(msg).then(replies=>{
        for (const m of replies) {
          try { this.runtime.receive(m,url); }
          catch (e) {
            if (!(e instanceof Refused)) throw e;
            this.refusals=(this.refusals??0)+1;
          }
        }
        this.schedule();
      }).catch(()=>this.fail()).finally(()=>this.inFlight--));
    };
    this.probe();
    await this.operator?.pulse(Date.now());
    this.schedule();
  }

  fail() { this.runtime.failedReplies=(this.runtime.failedReplies??0)+1; }

  ready() {
    if (!this.loading) this.loading=this.initialize().catch(e=>{this.loading=null;throw e;});
    return this.loading;
  }

  schedule() {
    const v=this.node.view();
    const {tables}=this.engine.tables(v.final);
    const busy = v.pool || v.tipHeight>v.height || v.treeSize || tables.lease.size || tables.room.size;
    const delay=this.operator?.active()?100:busy?epochMs:0;
    const due=Date.now()+delay;
    if (!delay || this.scheduled && this.scheduled.due<=due) return;
    this.scheduled={due};
    this.ctx.waitUntil(writeAlarm(this,this.scheduled));
  }

  probe() {
    const now=Date.now();
    if (this.lastProbe && now>=this.lastProbe && now-this.lastProbe<epochMs) return;
    this.lastProbe=now;
    this.runtime.receive(undefined);
  }

  async alarm() {
    await this.ready();
    this.scheduled=null;
    this.probe();
    await this.operator?.pulse(Date.now());
    this.schedule();
  }

  async exchange(bytes) {
    await this.ready();
    let reply;
    try { reply=this.runtime.receive(bytes); }
    catch (e) {
      // Gossip may arrive after the same transaction has finalized. This is
      // a protocol refusal, never a transport failure or an uncaught RPC error.
      if (!(e instanceof Refused)) throw e;
      this.refusals=(this.refusals??0)+1;
      return [];
    }
    if(bytes[0]===Msg.TX)this.operator?.touch();
    this.schedule();
    return reply;
  }

  async fetch(request) {
    await this.ready();
    const url=new URL(request.url);
    const {pathname} = url;
    const {node,engine,operator,runtime}=this;
    if (operator) this.probe();
    try {
      if(request.method==='GET'){
        if(pathname==='/genesis')return binary(this.genesis);
        if(pathname==='/view'||pathname==='/health'){
          const v=node.view();
          return Response.json({index:this.role,chain:hex(v.chain),height:v.height,tipHeight:v.tipHeight,view:v.view,
            hash:hex(v.hash),state:hex(engine.roots(v.final).state),pool:v.pool,pendingViews:v.pendingViews,
            treeSize:v.treeSize,syncWaits:operator?.syncWaits??0,throttled:this.throttled??0,peerRefusals:this.refusals??0,
            failedReplies:runtime.failedReplies??0,alarmFailures:this.alarmFailures??0,artifact:build.artifact});
        }
        if(pathname==='/checkpoint'){
          const v=node.view(),cert=node.head(v.height);
          if(!cert)return failure(404,'No checkpoint');
          const bytes=frames([cert,v.final]);
          return bytes.length>MAX_CHECKPOINT?failure(413,'Too large'):binary(bytes);
        }
      }
      if(request.method==='POST' && pathname==='/msg'){
        const bytes = new Uint8Array(await request.arrayBuffer());
        if(![Msg.STATUS,Msg.TX].includes(bytes[0]))return failure(403,'Peer traffic is private');
        const replies=this.runtime.receive(bytes);
        if (bytes[0]===Msg.TX) operator?.touch();
        this.schedule();
        return binary(frames(replies));
      }
      if(!operator)return failure(404,'Unknown endpoint');
      const response=await route(operator,request);
      this.schedule();
      if(pathname==='/info' && response?.ok) {
        const info=await response.json();
        return Response.json({...info,peers:paths.map(p=>url.origin+p)});
      }
      return response??failure(404,'Unknown endpoint');
    } catch(e) {
      if(e instanceof Refused)return failure(422,e.why);
      if(e.status && e.status>=400 && e.status<500)return failure(e.status,'Request refused');
      console.error('Replica operation failed',this.role,e.name);
      return failure(500,'Operation failed');
    }
  }
}

export default {
  async fetch(request,env) {
    if(!authorized(request,env)) return new Response('Private playtest',{status:401,headers:{'WWW-Authenticate':'Basic realm="Worldchain"'}});
    const url=new URL(request.url);
    if(request.headers.has('origin') && request.headers.get('origin')!==url.origin)return failure(403,'Wrong origin');
    if(!['GET','POST','PUT'].includes(request.method))return failure(405,'Unsupported method');
    const path=url.pathname;
    let out;
    if(request.method==='GET'&&(path==='/'||build.files.includes(path.slice(1)))) {
      out=await env.ASSETS.fetch(new Request(url));
    } else {
      const match=path.match(/^\/v\/([0-3])(\/.*)$/);
      const id=match?Number(match[1]):HUB;
      if(match)url.pathname=match[2];
      // Do not forward the invitation credential, cookies or user headers.
      const init={method:request.method,signal:request.signal};
      if(request.body){
        const limit=url.pathname==='/msg'?65536:131072;
        const reader=request.body.getReader(),data=new Uint8Array(limit);
        let at=0;
        for(;;){
          const {value,done}=await reader.read();
          if(done)break;
          if(at+value.length>limit){await reader.cancel();return failure(413,'Too large');}
          data.set(value,at);at+=value.length;
        }
        init.body=data.subarray(0,at);
      }
      out=await peer(env,id).fetch(new Request(url,init));
    }
    const headers=new Headers(out.headers);
    headers.set('cache-control','private, no-store');
    headers.set('x-content-type-options','nosniff');
    headers.set('content-security-policy',"default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
    return new Response(out.body,{status:out.status,headers});
  }
};
