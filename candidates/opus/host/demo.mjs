// One command for a local network: node host/demo.mjs [data directory]
import { hex, parseGenesis } from '../web/world.mjs';
import { launch, prepare } from './network.mjs';

const net = prepare({ dir: process.argv[2] ?? 'data', port: Number(process.env.PORT ?? 7100) });
const children = await Promise.all(['validator-0', 'validator-1', 'validator-2', 'validator-3', 'hub'].map((n) => launch(net, n)));
const stop = () => { for (const c of children) c.kill(); process.exit(0); };
process.on('SIGINT', stop).on('SIGTERM', stop);
console.log(`\nartifact ${hex(parseGenesis(net.genesis).artifact)}\nchain    ${hex(net.engine.nodeView(net.engine.nodeNew(net.genesis)).chain)}`);
console.log(`\nOpen ${net.hub} in two browser profiles, join in each, then choose Find match in both.`);
console.log(`Or let them play themselves: ${net.hub}/#auto=ann and ${net.hub}/#auto=bob`);
