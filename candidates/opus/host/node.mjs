// Disk and process glue for one chain node. Blood decides; this file stores and forwards.
//
// Order matters: journal, then node file, then network. A crash between any two steps loses
// messages, never promises. `fail` lets tests stop at each write.
//
// The node file is written only before this node signs something or finalizes a block. What it
// learned since then may be lost, because no vote depends on it: everything a vote relied on
// is in the state saved with that vote.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Msg, NO_SEED, OBSERVER, parseCertified, same } from '../web/world.mjs';

const sha = (b) => createHash('sha256').update(b).digest();

/** Replaces a file so that a reader sees the old bytes or the new ones, never a mixture. */
export function writeAtomic(file, bytes) {
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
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
    if (at < data.length) fs.ftruncateSync(this.fd, at);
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
    fs.writeSync(this.fd, Buffer.concat([head, sha(cert), cert]));
    fs.fsyncSync(this.fd);
    this.certs.push(cert);
  }

  close() { fs.closeSync(this.fd); }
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
    Object.assign(this, { engine, seed, fail, file: path.join(dir, 'node.bin') });
    this.journal = new Journal(path.join(dir, 'journal.bin'));
    if (fs.existsSync(this.file)) {
      this.state = new Uint8Array(fs.readFileSync(this.file));
      if (!same(this.view().chain, engine.nodeView(engine.nodeNew(genesis)).chain)) throw new Error('data directory belongs to another chain');
    } else {
      if (this.journal.certs.length) throw new Error('node.bin is missing; a validator must not guess whether it voted');
      this.state = engine.nodeNew(genesis, me);
    }
  }

  view() { return this.engine.nodeView(this.state); }

  /** Feeds one message, or time alone, and returns what to send. Refusals change nothing. */
  handle(now, msg) {
    const { node, actions } = this.engine.nodeStep(this.state, now, msg, this.seed);
    const out = { broadcast: [], reply: [], notarized: [], finalized: 0 };
    this.fail('before journal');
    for (const a of actions) {
      if (a.kind === 'final') { this.journal.append(a.height, a.cert); out.finalized = a.height; this.fail('after journal'); }
    }
    const promised = actions.some((a) => a.kind === 'final' || (a.kind === 'broadcast' && (a.bytes[0] === Msg.PROPOSAL || a.bytes[0] === Msg.VOTE)));
    if (promised) { writeAtomic(this.file, node); this.fail('after node'); }
    this.state = node;
    for (const a of actions) {
      if (a.kind === 'broadcast') out.broadcast.push(a.bytes);
      if (a.kind === 'reply') out.reply.push(a.bytes);
      if (a.kind === 'replay') out.reply.push(...this.journal.certs.slice(a.from, Math.min(a.to, a.from + 256)));
      if (a.kind === 'notarized') out.notarized.push(a.cert);
    }
    return out;
  }

  /** Saves what a clean stop would otherwise relearn. */
  close() { writeAtomic(this.file, this.state); this.journal.close(); }
}

/** Replays a journal from genesis in a new follower and returns its view. */
export function audit(engine, genesis, certs) {
  let node = engine.nodeNew(genesis);
  for (const c of certs) node = engine.nodeStep(node, parseCertified(c).epoch, c).node;
  return engine.nodeView(node);
}
