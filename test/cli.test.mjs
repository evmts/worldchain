import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { boot } from './harness.mjs';
import { hex, unb64 } from '../web/world.mjs';
import { describe } from '../web/studio.mjs';

const run=async(...args)=>(await promisify(execFile)(process.execPath,['host/studio.mjs',...args])).stdout.trim();
test('studio CLI builds a portable game and hands it to the pinned wallet without signing',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'worldchain-studio-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const source=join(dir,'game.json'), wasm=join(dir,'game.wasm');
  await run('new',source,'2');
  await assert.rejects(run('new',source,'2'),/EEXIST/);
  const game=JSON.parse(readFileSync(source));
  writeFileSync(source,JSON.stringify({...game,name:'Aurora',target:7}));
  await run('build',source);
  const bytes=new Uint8Array(readFileSync(wasm));
  assert.ok(WebAssembly.validate(bytes));
  const output=await run('test',wasm);
  assert.match(output,/64 ticks .+ [0-9a-f]{64}$/);
  assert.equal(await run('test',source),output);
  await boot(7580,async({net})=>{
    const {engine,genesis,hub}=net;
    assert.equal(describe(engine,bytes).name,'Aurora');
    const chain=hex(engine.nodeView(engine.nodeNew(genesis)).chain);
    await assert.rejects(run('deploy',wasm,hub,'0'.repeat(64)),/Wrong network/);
    const link=new URL((await run('deploy',wasm,hub,chain)).split('\n').at(-1));
    assert.equal(link.origin,hub);
    const fragment=new URLSearchParams(link.hash.slice(1));
    assert.equal(fragment.get('chain'),chain);
    assert.deepEqual(unb64(fragment.get('game')),bytes);
  });
});
