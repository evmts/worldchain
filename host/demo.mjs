// One command for a local network: node host/demo.mjs [data directory]
import { hex, parseGenesis } from '../web/world.mjs';
import { launch, prepare } from './network.mjs';

const net = prepare({ dir: process.argv[2] ?? 'data', port: Number(process.env.PORT ?? 7100) });
const names = ['validator-0', 'validator-1', 'validator-2', 'validator-3', 'hub'];
const children = new Set();
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) child.kill();
}
process.on('SIGINT', () => stop()).on('SIGTERM', () => stop());
try {
  await Promise.all(names.map(async (name) => {
    const child = await launch(net, name);
    if (stopping) return child.kill();
    children.add(child);
    child.once('exit', (code, signal) => {
      children.delete(child);
      if (stopping) return;
      console.error(`${name} stopped (${signal ?? code}). Stopping local network.`);
      stop(1);
    });
  }));
} catch (error) {
  console.error(error.message);
  stop(1);
}
if (!stopping) {
  console.log(`\nartifact ${hex(parseGenesis(net.genesis).artifact)}\nchain    ${hex(net.engine.nodeView(net.engine.nodeNew(net.genesis)).chain)}`);
  console.log(`\nOpen ${net.hub.replace('127.0.0.1','localhost')} to play or create a game with a passkey.`);
  console.log(`Or let them play themselves: ${net.hub}/#auto=ann and ${net.hub}/#auto=bob`);
}
