// Canonical little-endian binary codecs shared by Node host and browser UI.
// All protocol rules, state transitions, signature checks, and consensus live in Blood (world.wasm).

export const OP = {
  INIT_WORLD: 1,
  WORLD_ROOTS: 2,
  VALIDATE_TX: 3,
  APPLY_BLOCK: 4,
  CHECK_WRITE: 5,
  VERIFY_BLOB: 6,
  CHANNEL_INIT: 7,
  CHANNEL_STEP: 8,
  CHANNEL_VERIFY_TICK: 9,
  CHANNEL_REPLAY: 10,
  CONSENSUS_INIT: 11,
  CONSENSUS_PREPARE_PROPOSAL: 12,
  CONSENSUS_STEP: 13,
  SIGNING_PAYLOAD: 14,
  LEADER_FOR_EPOCH: 15,
  SCHEMA_EXPORT: 16,
  CHANNEL_ROOT: 17,
  BLOCK_HASH: 18,
};

export const SIGN_KIND = {
  TX: 1,
  PLAYER_INPUT: 2,
  HUB_TICK: 3,
  VOTE: 4,
  PROPOSAL: 5,
};

export const PLACEMENT = {
  SHARED: 0,
  COMMITTED: 1,
  CHANNEL: 2,
  LOCAL: 3,
};

export const SYS = {
  INGRESS: 1,
  RULES: 2,
  REACTIONS: 4,
  SETTLEMENT: 8,
  CHANNEL_SIM: 16,
};

export const COMP = {
  PLAYER_IDENTITY: 1,
  LOBBY_POS: 2,
  PLAYER_LEDGER: 3,
  CHANNEL_LOCK: 4,
  AVATAR_REF: 5,
  HUB_RECORD: 6,
  BLOB_META: 7,
  CHANNEL_RECORD: 8,
  MATCH_ENTITY: 9,
  LOCAL_CAMERA: 10,
  LOCAL_PREDICTION: 11,
};

export const BLOB_KIND = { MAP: 1, SPRITE: 2 };
export const ACT = { STAY: 0, UP: 1, DOWN: 2, LEFT: 3, RIGHT: 4 };
export const FAULT = { EQUIVOCATION: 1, BAD_TRANSITION: 2 };
export const TX = {
  REGISTER_PLAYER: 1,
  LOBBY_MOVE: 2,
  REGISTER_HUB: 3,
  COMMIT_BLOB: 4,
  OPEN_CHANNEL: 5,
  SUBMIT_SETTLEMENT: 6,
  SUBMIT_FAULT: 7,
};
export const EV = { ADVANCE_EPOCH: 1, ON_PROPOSAL: 2, ON_VOTE: 3 };
export const CONS_ACT = {
  WANT_VOTE: 1,
  NOTARIZED: 2,
  FINALIZED: 3,
  EQUIVOCATION: 4,
  HALT_CORRUPT: 5,
};

export const ERR_NAMES = {
  1: "TRUNCATED",
  2: "TRAILING_BYTES",
  3: "INVALID_TAG",
  4: "SIZE_EXCEEDED",
  5: "UNSORTED_OR_DUP",
  6: "OVERFLOW",
  7: "MALFORMED",
  10: "UNKNOWN_COMPONENT",
  11: "PLACEMENT_VIOLATION",
  12: "SYSTEM_NOT_PERMITTED",
  20: "BAD_SIGNATURE",
  21: "BAD_NONCE",
  22: "NOT_FOUND",
  23: "ALREADY_EXISTS",
  24: "SEAT_LOCKED",
  25: "INSUFFICIENT_CREDITS",
  26: "INSUFFICIENT_BOND",
  27: "INVALID_STATE",
  28: "DIGEST_MISMATCH",
  29: "BAD_MAP",
  30: "BAD_SPRITE",
  31: "INVALID_ACTION",
  32: "MATCH_FINISHED",
  33: "MATCH_NOT_FINISHED",
  34: "TICK_MISMATCH",
  35: "ROOT_MISMATCH",
  36: "FAULT_INVALID",
  37: "CREDIT_CONSERVATION",
  40: "BAD_HEIGHT",
  41: "BAD_PROPOSER",
  42: "PARENT_NOT_NOTARIZED",
  43: "NOT_LONGEST_CHAIN",
  44: "ALREADY_VOTED",
  45: "HALTED",
  46: "BAD_CHAIN_ID",
  47: "BAD_EPOCH",
  48: "FINALITY_CONFLICT",
};

export function toHex(u8) {
  let s = "";
  for (let i = 0; i < u8.length; i++) s += u8[i].toString(16).padStart(2, "0");
  return s;
}

export function fromHex(hex) {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesEq(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export const ZERO32 = new Uint8Array(32);
export const ZERO64 = new Uint8Array(64);

export class Writer {
  constructor(cap = 256) {
    this.buf = new Uint8Array(cap);
    this.len = 0;
  }
  ensure(n) {
    if (this.len + n <= this.buf.length) return;
    let next = this.buf.length * 2;
    while (next < this.len + n) next *= 2;
    const b = new Uint8Array(next);
    b.set(this.buf.subarray(0, this.len));
    this.buf = b;
  }
  u8(v) {
    this.ensure(1);
    this.buf[this.len++] = v & 0xff;
  }
  bool(v) {
    this.u8(v ? 1 : 0);
  }
  u16(v) {
    this.ensure(2);
    this.buf[this.len++] = v & 0xff;
    this.buf[this.len++] = (v >>> 8) & 0xff;
  }
  u32(v) {
    this.ensure(4);
    const dv = new DataView(this.buf.buffer, this.buf.byteOffset + this.len, 4);
    dv.setUint32(0, v >>> 0, true);
    this.len += 4;
  }
  i32(v) {
    this.ensure(4);
    const dv = new DataView(this.buf.buffer, this.buf.byteOffset + this.len, 4);
    dv.setInt32(0, v | 0, true);
    this.len += 4;
  }
  u64(v) {
    this.ensure(8);
    const dv = new DataView(this.buf.buffer, this.buf.byteOffset + this.len, 8);
    dv.setBigUint64(0, BigInt(v), true);
    this.len += 8;
  }
  i64(v) {
    this.ensure(8);
    const dv = new DataView(this.buf.buffer, this.buf.byteOffset + this.len, 8);
    dv.setBigInt64(0, BigInt(v), true);
    this.len += 8;
  }
  fixed(u8, expectedLen) {
    if (u8.length !== expectedLen) throw new Error(`expected ${expectedLen} bytes, got ${u8.length}`);
    this.ensure(expectedLen);
    this.buf.set(u8, this.len);
    this.len += expectedLen;
  }
  raw(u8) {
    this.ensure(u8.length);
    this.buf.set(u8, this.len);
    this.len += u8.length;
  }
  vec(u8) {
    this.u32(u8.length);
    this.raw(u8);
  }
  finish() {
    return this.buf.slice(0, this.len);
  }
}

export class Reader {
  constructor(u8) {
    this.buf = u8 instanceof Uint8Array ? u8 : new Uint8Array(u8);
    this.pos = 0;
  }
  remaining() {
    return this.buf.length - this.pos;
  }
  u8() {
    if (this.pos + 1 > this.buf.length) throw new Error("truncated u8");
    return this.buf[this.pos++];
  }
  bool() {
    const b = this.u8();
    if (b !== 0 && b !== 1) throw new Error(`bad bool ${b}`);
    return b === 1;
  }
  u16() {
    if (this.pos + 2 > this.buf.length) throw new Error("truncated u16");
    const v = this.buf[this.pos] | (this.buf[this.pos + 1] << 8);
    this.pos += 2;
    return v;
  }
  u32() {
    if (this.pos + 4 > this.buf.length) throw new Error("truncated u32");
    const dv = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 4);
    const v = dv.getUint32(0, true);
    this.pos += 4;
    return v;
  }
  i32() {
    if (this.pos + 4 > this.buf.length) throw new Error("truncated i32");
    const dv = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 4);
    const v = dv.getInt32(0, true);
    this.pos += 4;
    return v;
  }
  u64() {
    if (this.pos + 8 > this.buf.length) throw new Error("truncated u64");
    const dv = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8);
    const v = dv.getBigUint64(0, true);
    this.pos += 8;
    return v;
  }
  i64() {
    if (this.pos + 8 > this.buf.length) throw new Error("truncated i64");
    const dv = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8);
    const v = dv.getBigInt64(0, true);
    this.pos += 8;
    return v;
  }
  fixed(n) {
    if (this.pos + n > this.buf.length) throw new Error(`truncated fixed(${n})`);
    const out = this.buf.slice(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  vec() {
    const n = this.u32();
    return this.fixed(n);
  }
  done() {
    if (this.pos !== this.buf.length) throw new Error(`trailing ${this.buf.length - this.pos} bytes`);
  }
}

export function encodeGenesisConfig(cfg, w = new Writer()) {
  w.fixed(cfg.networkSalt, 32);
  w.fixed(cfg.wasmDigest, 32);
  w.u32(cfg.validators.length);
  for (const pk of cfg.validators) w.fixed(pk, 32);
  w.u64(cfg.challengeWindow);
  w.u64(cfg.channelTimeout);
  w.u64(cfg.initialCredits);
  return w;
}

export function encodeTx(tx, w = new Writer()) {
  w.u8(tx.type);
  switch (tx.type) {
    case TX.REGISTER_PLAYER:
      w.fixed(tx.pubkey, 32);
      w.vec(typeof tx.name === "string" ? new TextEncoder().encode(tx.name) : tx.name);
      w.u64(tx.spriteBlobId ?? 0n);
      w.fixed(tx.sig ?? ZERO64, 64);
      break;
    case TX.LOBBY_MOVE:
      w.fixed(tx.pubkey, 32);
      w.u64(tx.nonce);
      w.i32(tx.dx);
      w.i32(tx.dy);
      w.u64(tx.spriteBlobId ?? 0n);
      w.fixed(tx.sig ?? ZERO64, 64);
      break;
    case TX.REGISTER_HUB:
      w.fixed(tx.pubkey, 32);
      w.u64(tx.nonce);
      w.u64(tx.bondAmount);
      w.fixed(tx.sig ?? ZERO64, 64);
      break;
    case TX.COMMIT_BLOB:
      w.fixed(tx.pubkey, 32);
      w.u64(tx.nonce);
      w.u8(tx.kind);
      w.u32(tx.byteLen);
      w.fixed(tx.digest, 32);
      w.fixed(tx.sig ?? ZERO64, 64);
      break;
    case TX.OPEN_CHANNEL:
      w.fixed(tx.seat0, 32);
      w.fixed(tx.seat1, 32);
      w.fixed(tx.hub, 32);
      w.u64(tx.mapBlobId);
      w.u64(tx.stake);
      w.u64(tx.nonce0);
      w.u64(tx.nonce1);
      w.u64(tx.hubNonce);
      w.fixed(tx.sig0 ?? ZERO64, 64);
      w.fixed(tx.sig1 ?? ZERO64, 64);
      w.fixed(tx.hubSig ?? ZERO64, 64);
      break;
    case TX.SUBMIT_SETTLEMENT:
      w.fixed(tx.submitter, 32);
      w.u64(tx.nonce);
      w.fixed(tx.channelId, 32);
      w.vec(tx.mapBytes);
      w.vec(tx.tickLogBytes);
      w.fixed(tx.sig ?? ZERO64, 64);
      break;
    case TX.SUBMIT_FAULT:
      w.fixed(tx.submitter, 32);
      w.u64(tx.nonce);
      w.fixed(tx.channelId, 32);
      w.u8(tx.faultKind);
      w.vec(tx.proofBytes);
      w.fixed(tx.sig ?? ZERO64, 64);
      break;
    default:
      throw new Error(`unknown tx type ${tx.type}`);
  }
  return w;
}

export function decodeTx(r) {
  const type = r.u8();
  switch (type) {
    case TX.REGISTER_PLAYER:
      return { type, pubkey: r.fixed(32), name: r.vec(), spriteBlobId: r.u64(), sig: r.fixed(64) };
    case TX.LOBBY_MOVE:
      return { type, pubkey: r.fixed(32), nonce: r.u64(), dx: r.i32(), dy: r.i32(), spriteBlobId: r.u64(), sig: r.fixed(64) };
    case TX.REGISTER_HUB:
      return { type, pubkey: r.fixed(32), nonce: r.u64(), bondAmount: r.u64(), sig: r.fixed(64) };
    case TX.COMMIT_BLOB:
      return { type, pubkey: r.fixed(32), nonce: r.u64(), kind: r.u8(), byteLen: r.u32(), digest: r.fixed(32), sig: r.fixed(64) };
    case TX.OPEN_CHANNEL:
      return {
        type, seat0: r.fixed(32), seat1: r.fixed(32), hub: r.fixed(32),
        mapBlobId: r.u64(), stake: r.u64(), nonce0: r.u64(), nonce1: r.u64(), hubNonce: r.u64(),
        sig0: r.fixed(64), sig1: r.fixed(64), hubSig: r.fixed(64),
      };
    case TX.SUBMIT_SETTLEMENT:
      return { type, submitter: r.fixed(32), nonce: r.u64(), channelId: r.fixed(32), mapBytes: r.vec(), tickLogBytes: r.vec(), sig: r.fixed(64) };
    case TX.SUBMIT_FAULT:
      return { type, submitter: r.fixed(32), nonce: r.u64(), channelId: r.fixed(32), faultKind: r.u8(), proofBytes: r.vec(), sig: r.fixed(64) };
    default:
      throw new Error(`unknown tx type ${type}`);
  }
}

export function encodeSignedTick(t, w = new Writer()) {
  w.u16(t.tick);
  w.fixed(t.prevTickHash, 32);
  w.u8(t.p0Action);
  w.bool(Boolean(t.p0HasSig));
  if (t.p0HasSig) w.fixed(t.p0Sig, 64);
  w.u8(t.p1Action);
  w.bool(Boolean(t.p1HasSig));
  if (t.p1HasSig) w.fixed(t.p1Sig, 64);
  w.fixed(t.claimedChannelRoot, 32);
  w.fixed(t.hubSig, 64);
  return w;
}

export function decodeSignedTick(r) {
  const tick = r.u16();
  const prevTickHash = r.fixed(32);
  const p0Action = r.u8();
  const p0HasSig = r.bool();
  const p0Sig = p0HasSig ? r.fixed(64) : ZERO64;
  const p1Action = r.u8();
  const p1HasSig = r.bool();
  const p1Sig = p1HasSig ? r.fixed(64) : ZERO64;
  const claimedChannelRoot = r.fixed(32);
  const hubSig = r.fixed(64);
  return { tick, prevTickHash, p0Action, p0HasSig, p0Sig, p1Action, p1HasSig, p1Sig, claimedChannelRoot, hubSig };
}

export function encodeTickLog(ticks) {
  const w = new Writer(64 + ticks.length * 260);
  w.u32(ticks.length);
  for (const t of ticks) encodeSignedTick(t, w);
  return w.finish();
}

export function decodeStateRoots(r) {
  return {
    entitiesRoot: r.fixed(32),
    componentsRoot: r.fixed(32),
    resourcesRoot: r.fixed(32),
    systemsRoot: r.fixed(32),
    placementRoot: r.fixed(32),
    blobsRoot: r.fixed(32),
    channelsRoot: r.fixed(32),
    eventRoot: r.fixed(32),
    stateRoot: r.fixed(32),
  };
}

export function decodeWorld(bytes) {
  const r = bytes instanceof Reader ? bytes : new Reader(bytes);
  const res = {
    chainId: r.fixed(32),
    genesisHash: r.fixed(32),
    wasmDigest: r.fixed(32),
    height: r.u64(),
    epoch: r.u64(),
    nextEntityId: r.u64(),
    nextBlobId: r.u64(),
    challengeWindow: r.u64(),
    channelTimeout: r.u64(),
    initialCredits: r.u64(),
    totalMintedCredits: r.u64(),
    burnedCredits: r.u64(),
  };
  const entN = r.u32();
  const entities = [];
  for (let i = 0; i < entN; i++) {
    entities.push({ id: r.u64(), kind: r.u8(), createdHeight: r.u64() });
  }
  const plN = r.u32();
  const players = [];
  for (let i = 0; i < plN; i++) {
    players.push({
      entityId: r.u64(),
      pubkey: r.fixed(32),
      nameBytes: r.vec(),
      x: r.i32(),
      y: r.i32(),
      nonce: r.u64(),
      credits: r.u64(),
      wins: r.u32(),
      losses: r.u32(),
      draws: r.u32(),
      score: r.u64(),
      spriteBlobId: r.u64(),
      hasLock: r.bool(),
      lockedChannel: r.fixed(32),
    });
  }
  const hubN = r.u32();
  const hubs = [];
  for (let i = 0; i < hubN; i++) {
    hubs.push({
      entityId: r.u64(),
      pubkey: r.fixed(32),
      nonce: r.u64(),
      bondBalance: r.u64(),
      reservedBond: r.u64(),
      settledCount: r.u32(),
      faultCount: r.u32(),
      cancelledCount: r.u32(),
      reputation: r.i64(),
    });
  }
  const blobN = r.u32();
  const blobs = [];
  for (let i = 0; i < blobN; i++) {
    blobs.push({
      blobId: r.u64(),
      entityId: r.u64(),
      kind: r.u8(),
      byteLen: r.u32(),
      digest: r.fixed(32),
      publisherEntity: r.u64(),
      committedHeight: r.u64(),
    });
  }
  const chN = r.u32();
  const channels = [];
  for (let i = 0; i < chN; i++) {
    channels.push({
      channelId: r.fixed(32),
      entityId: r.u64(),
      seat0: r.fixed(32),
      seat1: r.fixed(32),
      hub: r.fixed(32),
      mapBlobId: r.u64(),
      stake: r.u64(),
      openHeight: r.u64(),
      deadlineHeight: r.u64(),
      status: r.u8(),
      challengeUntil: r.u64(),
      winner: r.u8(),
      score0: r.u32(),
      score1: r.u32(),
      finalTick: r.u16(),
      logDigest: r.fixed(32),
    });
  }
  const evN = r.u32();
  const events = [];
  for (let i = 0; i < evN; i++) {
    events.push({
      seq: r.u32(),
      kind: r.u8(),
      height: r.u64(),
      entityId: r.u64(),
      refId: r.fixed(32),
      a: r.u64(),
      b: r.u64(),
    });
  }
  return { res, entities, players, hubs, blobs, channels, events };
}

export function decodeMatchState(bytes) {
  const r = bytes instanceof Reader ? bytes : new Reader(bytes);
  return {
    channelId: r.fixed(32),
    seat0: r.fixed(32),
    seat1: r.fixed(32),
    hub: r.fixed(32),
    mapDigest: r.fixed(32),
    width: r.u8(),
    height: r.u8(),
    maxTicks: r.u16(),
    tick: r.u16(),
    p0X: r.u8(),
    p0Y: r.u8(),
    p0Score: r.u32(),
    p1X: r.u8(),
    p1Y: r.u8(),
    p1Score: r.u32(),
    gemsRemaining: r.u16(),
    finished: r.bool(),
    winner: r.u8(),
    prevTickHash: r.fixed(32),
    tiles: r.vec(),
  };
}

export function decodeBlock(bytes) {
  const r = bytes instanceof Reader ? bytes : new Reader(bytes);
  const chainId = r.fixed(32);
  const height = r.u64();
  const epoch = r.u64();
  const parentHash = r.fixed(32);
  const proposerIdx = r.u8();
  const txsDigest = r.fixed(32);
  const stateRoot = r.fixed(32);
  const eventRoot = r.fixed(32);
  const proposerSig = r.fixed(64);
  const txN = r.u32();
  const txs = [];
  for (let i = 0; i < txN; i++) txs.push(decodeTx(r));
  return { chainId, height, epoch, parentHash, proposerIdx, txsDigest, stateRoot, eventRoot, proposerSig, txs };
}

export function encodeBlock(b, w = new Writer()) {
  w.fixed(b.chainId, 32);
  w.u64(b.height);
  w.u64(b.epoch);
  w.fixed(b.parentHash, 32);
  w.u8(b.proposerIdx);
  w.fixed(b.txsDigest, 32);
  w.fixed(b.stateRoot, 32);
  w.fixed(b.eventRoot, 32);
  w.fixed(b.proposerSig, 64);
  w.u32(b.txs.length);
  for (const tx of b.txs) encodeTx(tx, w);
  return w;
}

export function encodeVote(v, w = new Writer()) {
  w.fixed(v.chainId, 32);
  w.u64(v.epoch);
  w.fixed(v.blockHash, 32);
  w.u8(v.voterIdx);
  w.fixed(v.sig, 64);
  return w;
}

export function decodeConsensusState(bytes) {
  const r = bytes instanceof Reader ? bytes : new Reader(bytes);
  const chainId = r.fixed(32);
  const valN = r.u32();
  const validators = [];
  for (let i = 0; i < valN; i++) validators.push(r.fixed(32));
  const myIdx = r.u8();
  const currentEpoch = r.u64();
  const finalizedHeight = r.u64();
  const finalizedHash = r.fixed(32);
  const maxNotarizedHeight = r.u64();
  const headNotarizedHash = r.fixed(32);

  const veN = r.u32();
  const votedEpochs = [];
  for (let i = 0; i < veN; i++) votedEpochs.push({ epoch: r.u64(), blockHash: r.fixed(32) });

  const ovN = r.u32();
  const observedVotes = [];
  for (let i = 0; i < ovN; i++) observedVotes.push({ epoch: r.u64(), voterIdx: r.u8(), blockHash: r.fixed(32) });

  const opN = r.u32();
  const observedProposals = [];
  for (let i = 0; i < opN; i++) observedProposals.push({ epoch: r.u64(), proposerIdx: r.u8(), blockHash: r.fixed(32) });

  const eqN = r.u32();
  const equivocations = [];
  for (let i = 0; i < eqN; i++) {
    equivocations.push({ kind: r.u8(), epoch: r.u64(), validatorIdx: r.u8(), hashA: r.fixed(32), hashB: r.fixed(32) });
  }

  const blkN = r.u32();
  const blocks = [];
  for (let i = 0; i < blkN; i++) {
    blocks.push({
      blockHash: r.fixed(32),
      height: r.u64(),
      epoch: r.u64(),
      parentHash: r.fixed(32),
      proposerIdx: r.u8(),
      txsDigest: r.fixed(32),
      stateRoot: r.fixed(32),
      eventRoot: r.fixed(32),
      notarized: r.bool(),
      finalized: r.bool(),
      voteMask: r.u8(),
      worldBytes: r.vec(),
    });
  }
  const halted = r.bool();
  const haltReason = r.u16();
  return {
    chainId, validators, myIdx, currentEpoch,
    finalizedHeight, finalizedHash, maxNotarizedHeight, headNotarizedHash,
    votedEpochs, observedVotes, observedProposals, equivocations, blocks,
    halted, haltReason,
  };
}

export function decodeActions(r) {
  const n = r.u32();
  const actions = [];
  for (let i = 0; i < n; i++) {
    const kind = r.u8();
    if (kind === CONS_ACT.WANT_VOTE) {
      actions.push({ kind, epoch: r.u64(), blockHash: r.fixed(32), voterIdx: r.u8(), signPayload: r.vec() });
    } else if (kind === CONS_ACT.NOTARIZED || kind === CONS_ACT.FINALIZED) {
      actions.push({ kind, height: r.u64(), epoch: r.u64(), blockHash: r.fixed(32), stateRoot: r.fixed(32) });
    } else if (kind === CONS_ACT.EQUIVOCATION) {
      actions.push({ kind, eqKind: r.u8(), epoch: r.u64(), validatorIdx: r.u8(), hashA: r.fixed(32), hashB: r.fixed(32) });
    } else if (kind === CONS_ACT.HALT_CORRUPT) {
      actions.push({ kind, reasonCode: r.u16(), height: r.u64(), hashA: r.fixed(32), hashB: r.fixed(32) });
    } else {
      throw new Error(`unknown consensus action ${kind}`);
    }
  }
  return actions;
}

/// Build the default symmetric 12x12 Gem Rush arena map ("WCM1").
export function buildDefaultArenaMap(maxTicks = 32) {
  const width = 12;
  const height = 12;
  const w = new Writer(160);
  w.raw(new TextEncoder().encode("WCM1"));
  w.u8(width);
  w.u8(height);
  w.u16(maxTicks);
  w.u8(1); // p0_x
  w.u8(1); // p0_y
  w.u8(10); // p1_x
  w.u8(10); // p1_y
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let t = 0;
      const border = x === 0 || y === 0 || x === width - 1 || y === height - 1;
      const pillar = (x === 4 && y === 4) || (x === 7 && y === 7) || (x === 4 && y === 7) || (x === 7 && y === 4);
      if (border || pillar) {
        t = 1; // wall
      } else if ((x === 5 && y === 5) || (x === 6 && y === 6)) {
        t = 3; // bonus gem
      } else if (
        (x === 2 && y === 1) || (x === 3 && y === 2) || (x === 1 && y === 4) ||
        (x === 9 && y === 10) || (x === 8 && y === 9) || (x === 10 && y === 7) ||
        (x === 6 && y === 2) || (x === 5 && y === 9) || (x === 2 && y === 8) || (x === 9 && y === 3)
      ) {
        t = 2; // gem
      }
      w.u8(t);
    }
  }
  return w.finish();
}

/// Build a canonical 8x8 pixel avatar sprite ("WCS1", 82 bytes).
export function buildDefaultSprite(paletteRgb = [
  15, 23, 42,
  56, 189, 248,
  250, 204, 21,
  248, 250, 252,
]) {
  const w = new Writer(82);
  w.raw(new TextEncoder().encode("WCS1"));
  w.u8(8);
  w.u8(8);
  for (let i = 0; i < 12; i++) w.u8(paletteRgb[i] ?? 0);
  const art = [
    0, 0, 1, 1, 1, 1, 0, 0,
    0, 1, 1, 2, 2, 1, 1, 0,
    1, 1, 3, 1, 1, 3, 1, 1,
    1, 1, 1, 1, 1, 1, 1, 1,
    1, 2, 1, 3, 3, 1, 2, 1,
    0, 1, 1, 1, 1, 1, 1, 0,
    0, 0, 1, 0, 0, 1, 0, 0,
    0, 1, 1, 0, 0, 1, 1, 0,
  ];
  for (const p of art) w.u8(p);
  return w.finish();
}

export function decodeSpriteBytes(u8) {
  const r = new Reader(u8);
  const magic = new TextDecoder().decode(r.fixed(4));
  if (magic !== "WCS1") throw new Error("bad sprite magic");
  const width = r.u8();
  const height = r.u8();
  const palette = [];
  for (let i = 0; i < 4; i++) palette.push([r.u8(), r.u8(), r.u8()]);
  const pixels = r.fixed(width * height);
  return { width, height, palette, pixels };
}
