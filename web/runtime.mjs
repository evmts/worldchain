// Moves messages between a node and its peers over HTTP. Works in Node and in browsers.
// `node` is anything with `handle(now, msg)` and `view()`: a ChainNode on disk, or a Follower.
import { Msg, Refused, epochNow, unframes } from './world.mjs';

const IN_FLIGHT = 64;

export class Runtime {
  /**
   * @param {object} o
   * @param {string[]} o.peers Base URLs. A validator lists the other validators.
   * @param {boolean} [o.follower] Ask one peer at a time instead of all of them.
   * @param {(out: object) => void} [o.onChange] Called after every message that changed the node.
   */
  constructor({ node, epochMs, peers, follower = false, onChange = () => {} }) {
    Object.assign(this, { node, epochMs, peers, follower, onChange, turn: 0, load: new Map() });
  }

  start() {
    const beat = () => {
      if (this.stopped) return;
      this.receive(undefined);
      this.timer = setTimeout(beat, this.epochMs - (Date.now() % this.epochMs) + 2);
    };
    beat();
  }

  stop() { clearTimeout(this.timer); this.stopped = true; }

  /**
   * Handles a message. `from` is a URL to answer, or null to return the answers instead.
   * A refused transaction throws; other refused messages are peers being late or wrong.
   */
  receive(msg, from = null) {
    if (this.stopped) return [];
    let out;
    try { out = this.node.handle(epochNow(this.epochMs), msg); } catch (e) {
      if (!msg || !(e instanceof Refused) || msg[0] === Msg.TX) throw e;
      return [];
    }
    for (const b of out.broadcast) {
      if (this.follower && b[0] === Msg.STATUS) this.deliver(this.peers[this.turn++ % this.peers.length], b);
      else for (const p of this.peers) this.deliver(p, b);
    }
    if (from) for (const r of out.reply) this.deliver(from, r);
    if (msg) this.onChange(out);
    return from ? [] : out.reply;
  }

  async deliver(url, msg) {
    const load = this.load.get(url) ?? 0;
    if (load >= IN_FLIGHT) return;
    this.load.set(url, load + 1);
    try {
      const res = await fetch(`${url}/msg`, { method: 'POST', body: msg, signal: AbortSignal.timeout(2000) });
      if (res.ok) for (const r of unframes(new Uint8Array(await res.arrayBuffer()))) this.receive(r, url);
    } catch { /* A dead peer. Status messages repair the gap once it returns. */ } finally {
      this.load.set(url, this.load.get(url) - 1);
    }
  }
}

/** A node held in memory. It never votes, so losing it costs only a resync. */
export class Follower {
  constructor(engine, state) { Object.assign(this, { engine, state }); }
  view() { return this.engine.nodeView(this.state); }
  handle(now, msg) {
    const { node, actions } = this.engine.nodeStep(this.state, now, msg);
    this.state = node;
    const of = (k) => actions.filter((a) => a.kind === k);
    return {
      broadcast: of('broadcast').map((a) => a.bytes), reply: of('reply').map((a) => a.bytes),
      notarized: of('notarized').map((a) => a.cert), finals: of('final').map((a) => a.cert), finalized: of('final').at(-1)?.height ?? 0,
    };
  }
}
