// One validator process: node host/validator.mjs <config.json>
import fs from 'node:fs';
import { Engine, hex, parseGenesis } from '../web/world.mjs';
import { Runtime } from '../web/runtime.mjs';
import { ChainNode } from './node.mjs';
import { serve } from './http.mjs';

import { fileURLToPath } from 'node:url';

export async function startValidator({ index, port, origin, peers, node, engine, genesis, wasm, devnet }) {
  // The interval is part of the chain id. A copy in the config could only disagree with it.
  const runtime = new Runtime({ node, epochMs: parseGenesis(genesis).epochMs, peers });
  await serve({
    port, origin, devnet, runtime, genesis, wasm,
    routes: async (req, res, url) => {
      if (url.pathname !== '/view') return null;
      const v = node.view();
      return { index, height: v.height, tipHeight: v.tipHeight, view: v.view, epoch: v.view, pool: v.pool, pendingViews: v.pendingViews, roundCapacity: v.roundCapacity, atCapacity: v.pendingViews >= v.roundCapacity, treeSize: v.treeSize, hash: hex(v.hash), state: hex(engine.roots(v.final).state), journal: node.journal.certs.length };
    },
  });
  runtime.start();
  console.log(`validator ${index} listening on ${port}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const genesis = new Uint8Array(fs.readFileSync(config.genesis));
  const wasm = new Uint8Array(fs.readFileSync(config.wasm));
  const engine = await Engine.load(wasm, genesis);
  const node = new ChainNode({ engine, genesis, dir: config.dir, me: config.index, seed: new Uint8Array(fs.readFileSync(config.seed)) });
  await startValidator({ index: config.index, port: config.port, origin: config.origin, peers: config.peers, node, engine, genesis, wasm });
}
