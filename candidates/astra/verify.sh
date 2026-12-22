#!/bin/sh
set -eu
blood test --engine native
blood test --engine native --seeds 1025 -k 'seeded malformed'
blood check
blood lint
./build.sh
node --test test.mjs
node --input-type=module <<'NODE'
import {mkdtempSync,cpSync,readFileSync,rmSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
const dir=mkdtempSync('./.clean-')
try {
  for(const path of ['src','package.blood','build.sh'])cpSync(path,dir+'/'+path,{recursive:true})
  execFileSync('sh',['build.sh'],{cwd:dir,stdio:'inherit'})
  const artifact=readFileSync('world.wasm')
  assert(artifact.equals(readFileSync(dir+'/world.wasm')),'clean build digest mismatch')
  console.log('Matching WASM SHA-256', createHash('sha256').update(artifact).digest('hex'))
}finally{rmSync(dir,{recursive:true,force:true})}
NODE
