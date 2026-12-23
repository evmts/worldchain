// One validator process: node host/validator.mjs <config.json>
import fs from 'node:fs';
import { Engine, hex, parseGenesis } from '../web/world.mjs';
import { Runtime } from '../web/runtime.mjs';
import { ChainNode } from './node.mjs';
import { serve } from './http.mjs';

const { index, port, origin, peers, dir, seed, genesis: genesisFile, wasm: wasmFile } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const genesis = new Uint8Array(fs.readFileSync(genesisFile));
const wasm = new Uint8Array(fs.readFileSync(wasmFile));
const engine = await Engine.load(wasm, genesis);
const node = new ChainNode({ engine, genesis, dir, me: index, seed: new Uint8Array(fs.readFileSync(seed)) });
// The interval is part of the chain id. A copy in the config could only disagree with it.
const runtime = new Runtime({ node, epochMs: parseGenesis(genesis).epochMs, peers });
await serve({
  port, origin, runtime, genesis, wasm,
  routes: async (req, res, url) => {
    if (url.pathname !== '/view') return null;
    const v = node.view();
    return { index, height: v.height, tipHeight: v.tipHeight, view: v.view, epoch: v.view, pool: v.pool, pendingViews: v.pendingViews, roundCapacity: v.roundCapacity, atCapacity: v.pendingViews >= v.roundCapacity, treeSize: v.treeSize, hash: hex(v.hash), state: hex(engine.roots(v.final).state), journal: node.journal.certs.length };
  },
});
runtime.start();
console.log(`validator ${index} listening on ${port}`);
