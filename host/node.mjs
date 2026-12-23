// Disk and process glue for one chain node. Blood decides; this file stores and forwards.
//
// The checksummed snapshot contains any certificates about to be appended.
// Publish snapshot, then journal, then network. A crash can lose messages,
// never a vote already sent. Recovery completes interrupted journal appends.
//
// The node file is written only when Blood asks: before a new vote or certificate leaves, and
// when blocks become final. What the node learned since then may be lost, because no vote
// depends on it: everything a vote relied on is in the state saved with that vote.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { NO_SEED, OBSERVER, Reader, Vote, blob, frames, parseCertified, same, unframes } from '../web/world.mjs';

const sha = (b) => createHash('sha256').update(b).digest();

/** Replaces a file so that a reader sees the old bytes or the new ones, never a mixture. */
export function writeAtomic(file, bytes) {
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  const dir = fs.openSync(path.dirname(file), 'r');
  try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
}

/** Finalized blocks with their certificates. Frame: length, SHA-256, bytes. */
export class Journal {
  constructor(file) {
    this.file = file;
    this.certs = [];
    const data = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
    let at = 0;
    while (at < data.length) {
      const n = at + 36 <= data.length ? data.readUInt32LE(at) : Infinity;
      if (at + 36 + n > data.length) break; // a torn tail: the write never finished
      const body = data.subarray(at + 36, at + 36 + n);
      if (!sha(body).equals(data.subarray(at + 4, at + 36))) throw new Error(`journal is corrupt at byte ${at}`);
      this.certs.push(new Uint8Array(body));
      if (parseCertified(body).height !== this.certs.length) throw new Error(`journal skips a height at byte ${at}`);
      at += 36 + n;
    }
    this.fd = fs.openSync(file, 'a');
    if (at < data.length) { fs.ftruncateSync(this.fd, at); fs.fsyncSync(this.fd); }
  }

  /** Appending a height twice is harmless if the block is the same. Anything else is a fork. */
  append(height, cert) {
    if (height <= this.certs.length) {
      if (!same(parseCertified(this.certs[height - 1]).bytes, parseCertified(cert).bytes)) throw new Error(`fork: two finalized blocks at height ${height}`);
      return;
    }
    if (height !== this.certs.length + 1) throw new Error(`journal gap before height ${height}`);
    const head = Buffer.alloc(4);
    head.writeUInt32LE(cert.length);
    fs.writeFileSync(this.fd, Buffer.concat([head, sha(cert), cert]));
    fs.fsyncSync(this.fd);
    this.certs.push(cert);
  }

  close() { fs.closeSync(this.fd); }
}

// The magic and role are covered by the checksum. WCN1 held Streamlet state, which says
// nothing about Simplex votes. Never replace an unreadable snapshot with a fresh node.
const magic = Buffer.from('WCN2');
function save(file, me, state, tail) {
  const body = Buffer.concat([magic, Buffer.of(me), blob(state), frames(tail)]);
  writeAtomic(file, Buffer.concat([sha(body), body]));
}

function load(file, me) {
  const bytes = fs.readFileSync(file);
  const body = bytes.subarray(32);
  if (!sha(body).equals(bytes.subarray(0, 32)) || !body.subarray(0, 4).equals(magic)) {
    throw new Error('node.bin snapshot checksum or version mismatch');
  }
  if (body[4] !== me) throw new Error('snapshot belongs to another validator');
  const r = new Reader(new Uint8Array(body.subarray(5)));
  const state = r.blob();
  return { state, tail: unframes(r.b.subarray(r.at)) };
}

export class ChainNode {
  /**
   * @param {object} o
   * @param {import('../web/world.mjs').Engine} o.engine
   * @param {Uint8Array} o.genesis
   * @param {string} o.dir
   * @param {number} [o.me] Validator index. Omit to follow without voting.
   * @param {Uint8Array} [o.seed]
   * @param {(point: string) => void} [o.fail] Test hook, called around every write.
   */
  constructor({ engine, genesis, dir, me = OBSERVER, seed = NO_SEED, fail = () => {} }) {
    fs.mkdirSync(dir, { recursive: true });
    Object.assign(this, { engine, me, seed, fail, file: path.join(dir, 'node.bin') });
    const journalFile = path.join(dir, 'journal.bin');
    const initial = engine.nodeNew(genesis, me);
    if (!fs.existsSync(this.file)) {
      // Even an empty journal can be paired with a prior unfinalized vote.
      if (fs.existsSync(journalFile)) throw new Error('node.bin is missing; a validator must not guess whether it voted');
      save(this.file, me, initial, []);
    }
    const { state, tail } = load(this.file, me);
    this.state = state;
    const v = this.view();
    if (!same(v.chain, engine.nodeView(initial).chain)) throw new Error('data directory belongs to another chain');
    this.journal = new Journal(journalFile);
    try {
      const certs = this.journal.certs;
      const gap = v.height - certs.length;
      if (gap < 0 || gap > tail.length) throw new Error('snapshot and journal heights diverge');
      const missing = tail.slice(tail.length - gap);
      // Re-execute exactly the finalized prefix through Blood as an observer. Every batch
      // of appends ends with a finalization, so the observer finalizes the same head.
      const replay = audit(engine, genesis, certs.concat(missing));
      if (replay.height !== v.height || !same(replay.hash, v.hash) || !same(replay.final, v.final)) {
        throw new Error('snapshot and journal histories diverge');
      }
      for (const cert of missing) this.journal.append(parseCertified(cert).height, cert);
    } catch (err) {
      this.journal.close();
      throw err;
    }
  }

  view() { return this.engine.nodeView(this.state); }

  /** Feeds one message, or time alone, and returns what to send. Refusals change nothing. */
  handle(now, msg) {
    if (this.failed) throw new Error('restart required after persistence failure');
    const { node, actions } = this.engine.nodeStep(this.state, now, msg, this.seed);
    const out = { broadcast: [], reply: [], notarized: [], finalized: 0 };
    const finals = actions.filter(a => a.kind === 'final');
    if (actions.some(a => a.kind === 'persist')) {
      this.failed = true;
      this.fail('before journal');
      const tail = finals.length ? finals.map(a => a.cert) : this.journal.certs.slice(-1);
      save(this.file, this.me, node, tail);
      this.fail('after node');
      for (const { height, cert } of finals) {
        this.journal.append(height, cert);
        out.finalized = height;
        this.fail('after journal');
      }
      this.failed = false;
    }
    this.state = node;
    out.finals = finals.map(a => a.cert);
    for (const a of actions) {
      if (a.kind === 'broadcast') out.broadcast.push(a.bytes);
      if (a.kind === 'reply') out.reply.push(a.bytes);
      if (a.kind === 'replay') out.reply.push(...this.replay(a.from, a.to));
      if (a.kind === 'notarized') out.notarized.push(a.cert);
    }
    return out;
  }

  /** Aim for 256 KiB or 256 entries. Finish the current batch even if it is
   * larger, since stopping at a notarization could strand a follower. */
  replay(from, to) {
    const { certs } = this.journal;
    let end = from, bytes = 0;
    while (end < to && end - from < 256) {
      const size = certs[end].length + 4;
      if (end > from && bytes + size > 256 * 1024) break;
      bytes += size;
      end++;
    }
    while (end < to && parseCertified(certs[end - 1]).kind !== Vote.FINALIZE) end++;
    return certs.slice(from, end);
  }

  /** Saves what a clean stop would otherwise relearn. */
  close() {
    try {
      if (!this.failed) save(this.file, this.me, this.state, this.journal.certs.slice(-1));
    } finally { this.journal.close(); }
  }
}

/** Replays a journal from genesis in a new follower and returns its view. */
export function audit(engine, genesis, certs) {
  let node = engine.nodeNew(genesis);
  for (const c of certs) node = engine.nodeStep(node, parseCertified(c).epoch, c).node;
  return engine.nodeView(node);
}
