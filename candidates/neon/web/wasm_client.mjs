// Thin WebAssembly binding to the compiled Anomaly Blood world.wasm module.
// Works identically in Node.js (validators, hub, tests) and browsers (Chromium).

import {
  OP, SIGN_KIND, ERR_NAMES,
  Writer, Reader, toHex, bytesEq,
  encodeGenesisConfig, encodeTx, encodeSignedTick, encodeBlock, encodeVote,
  decodeStateRoots, decodeActions,
} from "./codec.mjs";

export class WcProtocolError extends Error {
  constructor(code, detail = 0) {
    const name = ERR_NAMES[code] ?? `ERR_${code}`;
    super(`Worldchain error ${name} (code=${code}, detail=${detail})`);
    this.code = code;
    this.detail = detail;
    this.errorName = name;
  }
}

export class WorldWasm {
  constructor(wasmModule, wasmDigest, { freshPerCall = false } = {}) {
    this.module = wasmModule;
    this.wasmDigest = wasmDigest;
    this.freshPerCall = freshPerCall;
    this._sharedInst = null;
    if (!freshPerCall) {
      this._sharedInst = this._instantiate();
    }
  }

  static async fromBytes(wasmBytes, { expectedDigest = null, freshPerCall = false } = {}) {
    const u8 = wasmBytes instanceof Uint8Array ? wasmBytes : new Uint8Array(wasmBytes);
    const mod = await WebAssembly.compile(u8);
    const imports = WebAssembly.Module.imports(mod);
    if (imports.length !== 0) {
      throw new Error(`world.wasm must be import-free, found ${imports.length} imports`);
    }
    // Instantiate once to verify SHA-256 of the module bytes using Blood's own wc_sha256!
    const tmp = new WorldWasm(mod, new Uint8Array(32), { freshPerCall: false });
    const actualDigest = tmp.sha256(u8);
    if (expectedDigest && !bytesEq(actualDigest, expectedDigest)) {
      throw new Error(
        `world.wasm digest mismatch: expected ${toHex(expectedDigest)}, got ${toHex(actualDigest)}`
      );
    }
    return new WorldWasm(mod, actualDigest, { freshPerCall });
  }

  _instantiate() {
    const inst = new WebAssembly.Instance(this.module, {});
    if (typeof inst.exports.__wasm_call_ctors === "function") {
      inst.exports.__wasm_call_ctors();
    }
    return inst;
  }

  _withInstance(fn) {
    const inst = this.freshPerCall ? this._instantiate() : this._sharedInst;
    return fn(inst.exports);
  }

  _alloc(e, u8) {
    const n = Math.max(1, u8.length);
    const ptr = e.blood_alloc(n, 16) >>> 0;
    if (ptr === 0) throw new Error("blood_alloc failed");
    if (u8.length > 0) new Uint8Array(e.memory.buffer, ptr, u8.length).set(u8);
    return { ptr, n, len: u8.length };
  }

  _free(e, h) {
    e.blood_free(h.ptr, h.n);
  }

  sha256(input) {
    const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
    return this._withInstance((e) => {
      const inp = this._alloc(e, u8);
      const outPtr = e.blood_alloc(32, 16) >>> 0;
      try {
        const rc = e.wc_sha256(inp.ptr, inp.len, outPtr, 32);
        if (rc !== 32) throw new Error(`wc_sha256 failed rc=${rc}`);
        return new Uint8Array(e.memory.buffer, outPtr, 32).slice();
      } finally {
        this._free(e, inp);
        e.blood_free(outPtr, 32);
      }
    });
  }

  ed25519Public(seed32) {
    return this._withInstance((e) => {
      const s = this._alloc(e, seed32);
      const outPtr = e.blood_alloc(32, 16) >>> 0;
      try {
        const rc = e.wc_ed25519_public(s.ptr, s.len, outPtr, 32);
        if (rc !== 32) throw new Error(`wc_ed25519_public failed rc=${rc}`);
        return new Uint8Array(e.memory.buffer, outPtr, 32).slice();
      } finally {
        this._free(e, s);
        e.blood_free(outPtr, 32);
      }
    });
  }

  ed25519Sign(seed32, msg) {
    const m = msg instanceof Uint8Array ? msg : new Uint8Array(msg);
    return this._withInstance((e) => {
      const s = this._alloc(e, seed32);
      const mb = this._alloc(e, m);
      const outPtr = e.blood_alloc(64, 16) >>> 0;
      try {
        const rc = e.wc_ed25519_sign(s.ptr, s.len, mb.ptr, mb.len, outPtr, 64);
        if (rc !== 64) throw new Error(`wc_ed25519_sign failed rc=${rc}`);
        return new Uint8Array(e.memory.buffer, outPtr, 64).slice();
      } finally {
        this._free(e, s);
        this._free(e, mb);
        e.blood_free(outPtr, 64);
      }
    });
  }

  ed25519Verify(pubkey32, msg, sig64) {
    const m = msg instanceof Uint8Array ? msg : new Uint8Array(msg);
    return this._withInstance((e) => {
      const pk = this._alloc(e, pubkey32);
      const mb = this._alloc(e, m);
      const sg = this._alloc(e, sig64);
      try {
        return e.wc_ed25519_verify(pk.ptr, pk.len, mb.ptr, mb.len, sg.ptr, sg.len) === 1;
      } finally {
        this._free(e, pk);
        this._free(e, mb);
        this._free(e, sg);
      }
    });
  }

  callRaw(reqBytes, initialOutCap = 4096) {
    return this._withInstance((e) => {
      const req = this._alloc(e, reqBytes);
      let cap = Math.max(64, initialOutCap);
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          const outPtr = e.blood_alloc(cap, 16) >>> 0;
          if (outPtr === 0) throw new Error("blood_alloc out failed");
          try {
            const rc = e.wc_call(req.ptr, req.len, outPtr, cap);
            if (rc === -2) {
              const dv = new DataView(e.memory.buffer, outPtr, 4);
              cap = Math.max(cap * 2, dv.getUint32(0, true) + 16);
              continue;
            }
            if (rc < 1) throw new Error(`wc_call unexpected rc=${rc}`);
            const out = new Uint8Array(e.memory.buffer, outPtr, rc).slice();
            if (out[0] === 0) return out.subarray(1);
            if (out[0] === 1 && out.length >= 7) {
              const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
              throw new WcProtocolError(dv.getUint16(1, true), dv.getUint32(3, true));
            }
            throw new Error(`malformed wc_call outcome status=${out[0]}`);
          } finally {
            e.blood_free(outPtr, cap);
          }
        }
        throw new Error("wc_call output buffer resize limit exceeded");
      } finally {
        this._free(e, req);
      }
    });
  }

  initWorld(genesisCfg) {
    const w = new Writer();
    w.u8(OP.INIT_WORLD);
    encodeGenesisConfig(genesisCfg, w);
    return this.callRaw(w.finish(), 1024);
  }

  worldRoots(worldBytes) {
    const w = new Writer(1 + worldBytes.length);
    w.u8(OP.WORLD_ROOTS);
    w.raw(worldBytes);
    const out = this.callRaw(w.finish(), 320);
    const r = new Reader(out);
    const roots = decodeStateRoots(r);
    r.done();
    return roots;
  }

  validateTx(worldBytes, tx) {
    const w = new Writer(1 + worldBytes.length + 256);
    w.u8(OP.VALIDATE_TX);
    w.raw(worldBytes);
    encodeTx(tx, w);
    return this.callRaw(w.finish(), worldBytes.length + 512);
  }

  applyBlock(worldBytes, height, epoch, txs) {
    const w = new Writer(32 + worldBytes.length + txs.length * 256);
    w.u8(OP.APPLY_BLOCK);
    w.raw(worldBytes);
    w.u64(height);
    w.u64(epoch);
    w.u32(txs.length);
    for (const tx of txs) encodeTx(tx, w);
    const out = this.callRaw(w.finish(), worldBytes.length + 2048);
    // Last 288 bytes are StateRoots (9 * 32B); preceding bytes are encoded WorldState!
    const rootsStart = out.length - 288;
    const nextWorldBytes = out.slice(0, rootsStart);
    const roots = decodeStateRoots(new Reader(out.subarray(rootsStart)));
    return { worldBytes: nextWorldBytes, roots };
  }

  checkWrite(compId, scope, sysMask, byteLen) {
    const w = new Writer(16);
    w.u8(OP.CHECK_WRITE);
    w.u16(compId);
    w.u8(scope);
    w.u32(sysMask);
    w.u32(byteLen);
    this.callRaw(w.finish(), 32);
    return true;
  }

  verifyBlob(kind, expectedLen, expectedDigest, blobBytes) {
    const w = new Writer(64 + blobBytes.length);
    w.u8(OP.VERIFY_BLOB);
    w.u8(kind);
    w.u32(expectedLen);
    w.fixed(expectedDigest, 32);
    w.vec(blobBytes);
    this.callRaw(w.finish(), 32);
    return true;
  }

  channelInit(channelId, seat0, seat1, hub, mapBytes) {
    const w = new Writer(160 + mapBytes.length);
    w.u8(OP.CHANNEL_INIT);
    w.fixed(channelId, 32);
    w.fixed(seat0, 32);
    w.fixed(seat1, 32);
    w.fixed(hub, 32);
    w.vec(mapBytes);
    const out = this.callRaw(w.finish(), 1024);
    return {
      matchBytes: out.slice(0, out.length - 32),
      channelRoot: out.slice(out.length - 32),
    };
  }

  channelStep(matchBytes, p0Action, p1Action) {
    const w = new Writer(4 + matchBytes.length);
    w.u8(OP.CHANNEL_STEP);
    w.raw(matchBytes);
    w.u8(p0Action);
    w.u8(p1Action);
    const out = this.callRaw(w.finish(), matchBytes.length + 128);
    return {
      matchBytes: out.slice(0, out.length - 64),
      channelRoot: out.slice(out.length - 64, out.length - 32),
      tickHash: out.slice(out.length - 32),
    };
  }

  channelVerifyTick(chainId, matchBytes, signedTick) {
    const w = new Writer(300 + matchBytes.length);
    w.u8(OP.CHANNEL_VERIFY_TICK);
    w.fixed(chainId, 32);
    w.raw(matchBytes);
    encodeSignedTick(signedTick, w);
    const out = this.callRaw(w.finish(), matchBytes.length + 128);
    return {
      matchBytes: out.slice(0, out.length - 64),
      channelRoot: out.slice(out.length - 64, out.length - 32),
      tickHash: out.slice(out.length - 32),
    };
  }

  channelReplay(chainId, channelId, seat0, seat1, hub, mapBytes, tickLogBytes) {
    const w = new Writer(200 + mapBytes.length + tickLogBytes.length);
    w.u8(OP.CHANNEL_REPLAY);
    w.fixed(chainId, 32);
    w.fixed(channelId, 32);
    w.fixed(seat0, 32);
    w.fixed(seat1, 32);
    w.fixed(hub, 32);
    w.vec(mapBytes);
    w.vec(tickLogBytes);
    const out = this.callRaw(w.finish(), 1024);
    return {
      matchBytes: out.slice(0, out.length - 32),
      logDigest: out.slice(out.length - 32),
    };
  }

  channelRoot(matchBytes) {
    const w = new Writer(1 + matchBytes.length);
    w.u8(OP.CHANNEL_ROOT);
    w.raw(matchBytes);
    return this.callRaw(w.finish(), 64);
  }

  consensusInit(genesisCfg, myIdx) {
    const w = new Writer();
    w.u8(OP.CONSENSUS_INIT);
    encodeGenesisConfig(genesisCfg, w);
    w.u8(myIdx);
    return this.callRaw(w.finish(), 4096);
  }

  consensusPrepareProposal(consensusBytes, epoch, txs) {
    const w = new Writer(32 + consensusBytes.length + txs.length * 256);
    w.u8(OP.CONSENSUS_PREPARE_PROPOSAL);
    w.raw(consensusBytes);
    w.u64(epoch);
    w.u32(txs.length);
    for (const tx of txs) encodeTx(tx, w);
    const out = this.callRaw(w.finish(), 16384);
    const r = new Reader(out);
    // Block ends right before signPayload vec — walk block cleanly using decodeBlock offset!
    const blockStart = 0;
    // Read header fields + txs to locate exact split cleanly:
    r.fixed(32); r.u64(); r.u64(); r.fixed(32); r.u8();
    r.fixed(32); r.fixed(32); r.fixed(32); r.fixed(64);
    const txN = r.u32();
    // Skip txs by decoding them? Better: call decodeTx from codec!
    const txStart = r.pos;
    // Wait: re-use out slicing cleanly via helper below
    const { blockBytes, signPayload } = splitPreparedProposal(out);
    return { blockBytes, signPayload };
  }

  consensusStep(consensusBytes, eventBytes) {
    const w = new Writer(1 + consensusBytes.length + eventBytes.length);
    w.u8(OP.CONSENSUS_STEP);
    w.raw(consensusBytes);
    w.raw(eventBytes);
    const out = this.callRaw(w.finish(), consensusBytes.length + eventBytes.length + 8192);
    return splitConsensusStepOut(out);
  }

  signingPayloadTx(chainId, tx) {
    const w = new Writer(256);
    w.u8(OP.SIGNING_PAYLOAD);
    w.u8(SIGN_KIND.TX);
    w.fixed(chainId, 32);
    encodeTx(tx, w);
    const r = new Reader(this.callRaw(w.finish(), 512));
    return r.vec();
  }

  signingPayloadPlayerInput(chainId, channelId, tick, prevTickHash, seat, action) {
    const w = new Writer(128);
    w.u8(OP.SIGNING_PAYLOAD);
    w.u8(SIGN_KIND.PLAYER_INPUT);
    w.fixed(chainId, 32);
    w.fixed(channelId, 32);
    w.u16(tick);
    w.fixed(prevTickHash, 32);
    w.u8(seat);
    w.u8(action);
    const r = new Reader(this.callRaw(w.finish(), 256));
    return r.vec();
  }

  signingPayloadHubTick(chainId, channelId, tick, prevTickHash, p0Act, p1Act, nextChannelRoot) {
    const w = new Writer(160);
    w.u8(OP.SIGNING_PAYLOAD);
    w.u8(SIGN_KIND.HUB_TICK);
    w.fixed(chainId, 32);
    w.fixed(channelId, 32);
    w.u16(tick);
    w.fixed(prevTickHash, 32);
    w.u8(p0Act);
    w.u8(p1Act);
    w.fixed(nextChannelRoot, 32);
    const r = new Reader(this.callRaw(w.finish(), 256));
    return r.vec();
  }

  signingPayloadVote(chainId, epoch, blockHash, voterIdx) {
    const w = new Writer(96);
    w.u8(OP.SIGNING_PAYLOAD);
    w.u8(SIGN_KIND.VOTE);
    w.fixed(chainId, 32);
    w.u64(epoch);
    w.fixed(blockHash, 32);
    w.u8(voterIdx);
    const r = new Reader(this.callRaw(w.finish(), 256));
    return r.vec();
  }

  leaderForEpoch(chainId, numValidators, epoch) {
    const w = new Writer(48);
    w.u8(OP.LEADER_FOR_EPOCH);
    w.fixed(chainId, 32);
    w.u32(numValidators);
    w.u64(epoch);
    return this.callRaw(w.finish(), 16)[0];
  }

  schemaExport() {
    const out = this.callRaw(new Uint8Array([OP.SCHEMA_EXPORT]), 512);
    const r = new Reader(out);
    const systemsBytes = r.vec();
    const placementBytes = r.vec();
    const systemsRoot = r.fixed(32);
    const placementRoot = r.fixed(32);
    r.done();
    return { systemsBytes, placementBytes, systemsRoot, placementRoot };
  }

  blockHash(blockBytes) {
    const w = new Writer(1 + blockBytes.length);
    w.u8(OP.BLOCK_HASH);
    w.raw(blockBytes);
    return this.callRaw(w.finish(), 64);
  }
}

import { decodeBlock, decodeConsensusState } from "./codec.mjs";

function splitPreparedProposal(out) {
  const r = new Reader(out);
  decodeBlock(r);
  const blockEnd = r.pos;
  const signPayload = r.vec();
  r.done();
  return { blockBytes: out.slice(0, blockEnd), signPayload };
}

function splitConsensusStepOut(out) {
  const r = new Reader(out);
  decodeConsensusState(r);
  const stateEnd = r.pos;
  const actions = decodeActions(r);
  r.done();
  return { consensusBytes: out.slice(0, stateEnd), actions };
}

export function encodeEventAdvanceEpoch(newEpoch) {
  const w = new Writer(16);
  w.u8(1);
  w.u64(newEpoch);
  return w.finish();
}

export function encodeEventOnProposal(blockBytes) {
  const w = new Writer(1 + blockBytes.length);
  w.u8(2);
  w.raw(blockBytes);
  return w.finish();
}

export function encodeEventOnVote(vote) {
  const w = new Writer(160);
  w.u8(3);
  encodeVote(vote, w);
  return w.finish();
}
