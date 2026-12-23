// Quorum bootstrap is a separate trust choice. Ordinary followers start at
// genesis, execute every certified block and retain only the last node state.
import { MAX_CHECKPOINT, Refused, same } from './world.mjs';

export async function downloadCheckpoint(hub) {
  const response = await fetch(hub + '/checkpoint', {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 413) throw new Refused('TooLong');
  if (response.status === 404 || response.status >= 500) return null;
  if (!response.ok || !response.body) throw Error('Checkpoint unavailable');
  const reader = response.body.getReader();
  const bytes = new Uint8Array(MAX_CHECKPOINT);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return bytes.slice(0, size);
      if (value.length > bytes.length - size) throw new Refused('TooLong');
      bytes.set(value, size);
      size += value.length;
    }
  } finally { await reader.cancel(); }
}

export async function initialState(client, saved, pending, acceptCheckpoint) {
  const { engine, genesis, hub, store } = client;
  const initial = engine.nodeNew(genesis);
  if (saved != null) {
    const state = saved instanceof Uint8Array ? saved : saved.state;
    const view = engine.nodeView(state);
    const from = saved instanceof Uint8Array ? 0 : saved.from;
    if (!same(view.chain, engine.nodeView(initial).chain)) throw new Refused('BadGenesis');
    if (!Number.isInteger(from) || from < 0 || from > view.height) throw new Refused('Diverged');
    return { state, from };
  }
  if (!pending && acceptCheckpoint && await acceptCheckpoint()) {
    let bytes;
    try { bytes = await downloadCheckpoint(hub); }
    catch (error) {
      // No usable route to the hub. Peers can still supply the full journal.
      if (!(error instanceof TypeError) && error.name !== 'TimeoutError') throw error;
    }
    if (bytes) {
      const state = engine.nodeFromCheckpoint(genesis, bytes);
      const head = { state, from: engine.nodeView(state).height };
      // IndexedDB checks and inserts in one transaction. A concurrent tab may
      // already have saved a newer observer while the checkpoint was in flight.
      if (store.once) return initialState(client, await store.once('node', head), true);
      await store.put('node', head);
      return head;
    }
  }
  return { state: initial, from: 0 };
}
