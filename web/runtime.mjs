// Moves messages between a node and its peers over HTTP. Works in Node and in browsers.
// `node` is anything with `handle(now, msg)` and `view()`: a ChainNode on disk, or a Follower.
import { Msg, Refused, epochNow, unframes } from './world.mjs';

const IN_FLIGHT = 64;
// Enough for a full v3 journal page, unfinished finality batch and repair
// certificates. Bound the decoded bytes even for a chunked HTTP response.
const MAX_REPLY = 6 * 1024 * 1024;
async function reply(url, msg) {
  const abort = new AbortController();
  const expire = () => abort.abort();
  let timer = setTimeout(expire, 2000);
  try {
    // A redirect could move signed messages to a host outside the manifest. Over HTTPS the
    // type makes a browser ask the peer first, so other sites' pages cannot post here.
    const headers = url.startsWith('https:') ? { 'content-type': 'application/octet-stream' } : {};
    const res = await fetch(url + '/msg', { method: 'POST', body: msg, headers, redirect: 'error', signal: abort.signal });
    if (!res.ok || !res.body || Number(res.headers.get('content-length')) > MAX_REPLY) {
      abort.abort();
      return [];
    }
    const reader = res.body.getReader();
    let bytes = new Uint8Array(1024), size = 0;
    for (;;) {
      clearTimeout(timer);
      timer = setTimeout(expire, 5000);
      const { done, value } = await reader.read();
      if (done) return unframes(bytes.subarray(0, size), 512);
      if (size + value.length > MAX_REPLY) { abort.abort(); return []; }
      if (size + value.length > bytes.length) {
        const bigger = new Uint8Array(Math.min(MAX_REPLY, Math.max(bytes.length * 2, size + value.length)));
        bigger.set(bytes);
        bytes = bigger;
      }
      bytes.set(value, size);
      size += value.length;
    }
  } finally { clearTimeout(timer); }
}

/** One report for two handled messages, in order. */
const both = (a, b) => Object.fromEntries(Object.entries(a).map(([k, v]) => [k, Array.isArray(v) ? [...v, ...b[k]] : b[k] || v]));

export class Runtime {
  /**
   * @param {object} o
   * @param {string[]} o.peers Base URLs. A validator lists the other validators.
   * @param {boolean} [o.follower] Ask one peer at a time instead of all of them.
   * @param {(out: object) => void} [o.onChange] Called after every message that changed the node.
   * @param {() => boolean} [o.coalesce] Whether one call may cover the catch-up blocks between two pauses.
   */
  constructor({ node, epochMs, peers, follower = false, onChange = () => {}, coalesce = () => false }) {
    Object.assign(this, { node, epochMs, peers, follower, onChange, coalesce, turn: 0, load: new Map() });
  }

  start() {
    const beat = () => {
      if (this.stopped) return;
      if (this.paused) return;
      this.receive(undefined);
      this.timer = setTimeout(beat, this.epochMs - (Date.now() % this.epochMs) + 2);
    };
    this.beat = beat;
    beat();
  }

  setPaused(paused) {
    if (this.stopped || !!this.paused === paused) return;
    this.paused = paused;
    clearTimeout(this.timer);
    if (!paused) {
      this.nextProbe = 0;
      this.beat();
    }
  }

  stop() { clearTimeout(this.timer); this.stopped = true; }

  /**
   * Handles a message. `from` is a URL to answer, or null to return the answers instead.
   * A refused transaction throws; other refused messages are peers being late or wrong.
   * `held` collects what onChange may hear later.
   */
  receive(msg, from = null, held = null) {
    if (this.stopped) return [];
    let out;
    try { out = this.node.handle(epochNow(this.epochMs), msg); } catch (e) {
      if (!msg || !(e instanceof Refused) || msg[0] === Msg.TX) throw e;
      return [];
    }
    for (const b of out.broadcast) {
      if (this.follower && b[0] === Msg.STATUS) {
        // Keep checking independent peers even if the hub stays connected
        // but stops forwarding blocks. Never suppress transactions or replies.
        if (this.paused || this.probing || (this.streaming && Date.now() < this.nextProbe)) continue;
        this.nextProbe = Date.now() + Math.min(12000, 6 * this.epochMs);
        this.deliver(this.peers[this.turn++ % this.peers.length], b);
      } else for (const p of this.peers) this.deliver(p, b);
    }
    if (from) for (const r of out.reply) this.deliver(from, r);
    if (msg && held && this.coalesce()) held.push(out);
    else if (msg) this.onChange(out);
    return from ? [] : out.reply;
  }

  async deliver(url, msg) {
    const load = this.load.get(url) ?? 0;
    if (load >= IN_FLIGHT) return;
    this.load.set(url, load + 1);
    const probe = this.follower && msg[0] === Msg.STATUS;
    if (probe) this.probing = true;
    let more = false;
    try {
      const frames = await reply(url, msg);
      const before = probe && frames.length ? this.node.view().height : 0;
      let size = 0, count = 0;
      const held = [];
      const report = () => { if (held.length) this.onChange(held.splice(0).reduce(both)); };
      try {
        for (const frame of frames) {
          // Long catch-up must leave time for input, paint and suspension.
          if (probe && ++count % 8 === 0) {
            report();
            await new Promise(resolve => setTimeout(resolve, 0));
          }
          if (this.stopped || this.paused) return;
          this.receive(frame, url, probe ? held : null);
          size += frame.length + 4;
        }
      } finally { report(); } // A bad frame must not hide the blocks before it.
      // A full page can end at a perfectly contiguous finalization. There
      // need not be a gap for Blood to detect. Continue only on real progress.
      more = probe && (frames.length >= 256 || size >= 240 * 1024) && this.node.view().height > before;
    } catch {
      // No peer URL, payload or user data in diagnostics.
      this.failedReplies = (this.failedReplies ?? 0) + 1;
    } finally {
      this.load.set(url, this.load.get(url) - 1);
      if (probe) this.probing = false;
    }
    if (more && !this.stopped && !this.paused) {
      this.nextProbe = 0;
      this.receive(undefined);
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
