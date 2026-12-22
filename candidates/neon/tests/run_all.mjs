// Comprehensive Worldchain (Anomaly Blood 0.0.19 WASM) verification suite.
// Covers:
//   1. Freestanding WASM boundary, RFC 8032 / node:crypto parity, fresh-instance determinism, replay latency
//   2. Independent node:crypto 9-root verifier + placement/system/size enforcement + external blob checks
//   3. Differential Gem Rush oracle (Blood WASM vs independent JS model) + seeded codec fuzzing
//   4. Full channel lifecycle: lock races, hub loss direct settlement, bad-root & equivocation slashing, timeout, conservation
//   5. 4-validator Streamlet under partition/drop/reorder/crash + 1 Byzantine equivocator, plus 2-equivocator conflict control
//   6. Durable fsync journal crash-at-every-write-point recovery + mid-log corruption halt + follower restart parity
//   7. Live HTTP/WS demo server end-to-end integration test

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ACT, BLOB_KIND, COMP, CONS_ACT, FAULT, PLACEMENT, SYS, TX, ZERO32, ZERO64,
  Writer, Reader, toHex, fromHex, bytesEq,
  encodeTx, encodeSignedTick, encodeTickLog, encodeBlock, decodeBlock,
  decodeWorld, decodeMatchState, decodeConsensusState,
  buildDefaultArenaMap, buildDefaultSprite,
} from "../web/codec.mjs";
import {
  WorldWasm, WcProtocolError,
  encodeEventOnProposal, encodeEventOnVote,
} from "../web/wasm_client.mjs";
import { DurableJournal, JournalCorruptionError } from "../host/journal.mjs";
import { ValidatorNode, ValidatorCluster } from "../host/validator.mjs";
import { OperatorHub } from "../host/hub.mjs";
import { startDemoServer } from "../host/demo.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const WASM_PATH = path.join(ROOT, "world.wasm");

function makeSeed(tag) {
  const s = new Uint8Array(32);
  for (let i = 0; i < 32; i++) s[i] = (tag * 41 + i * 23 + 9) & 0xff;
  return s;
}

function nodeHashDomain(tagStr, payload) {
  const tag = Buffer.from(tagStr, "ascii");
  const len = Buffer.alloc(2);
  len.writeUInt16LE(tag.length, 0);
  return new Uint8Array(
    crypto.createHash("sha256").update(len).update(tag).update(Buffer.from(payload)).digest()
  );
}

// Independent node:crypto recomputation of ALL 9 StateRoots directly from decoded WorldState!
function independentComputeStateRoots(world, systemsBytes, placementBytes) {
  const bEnt = new Writer();
  bEnt.u32(world.entities.length);
  for (const e of world.entities) {
    bEnt.u64(e.id); bEnt.u8(e.kind); bEnt.u64(e.createdHeight);
  }
  const entitiesRoot = nodeHashDomain("wc:v1:entities", bEnt.finish());

  const bComp = new Writer();
  bComp.u32(world.players.length);
  for (const p of world.players) {
    bComp.u64(p.entityId); bComp.fixed(p.pubkey, 32); bComp.vec(p.nameBytes);
    bComp.i32(p.x); bComp.i32(p.y); bComp.u64(p.nonce); bComp.u64(p.credits);
    bComp.u32(p.wins); bComp.u32(p.losses); bComp.u32(p.draws); bComp.u64(p.score);
    bComp.u64(p.spriteBlobId); bComp.bool(p.hasLock); bComp.fixed(p.lockedChannel, 32);
  }
  bComp.u32(world.hubs.length);
  for (const h of world.hubs) {
    bComp.u64(h.entityId); bComp.fixed(h.pubkey, 32); bComp.u64(h.nonce);
    bComp.u64(h.bondBalance); bComp.u64(h.reservedBond);
    bComp.u32(h.settledCount); bComp.u32(h.faultCount); bComp.u32(h.cancelledCount);
    bComp.i64(h.reputation);
  }
  const componentsRoot = nodeHashDomain("wc:v1:components", bComp.finish());

  const bRes = new Writer();
  const r = world.res;
  bRes.fixed(r.chainId, 32); bRes.fixed(r.genesisHash, 32); bRes.fixed(r.wasmDigest, 32);
  bRes.u64(r.height); bRes.u64(r.epoch); bRes.u64(r.nextEntityId); bRes.u64(r.nextBlobId);
  bRes.u64(r.challengeWindow); bRes.u64(r.channelTimeout);
  bRes.u64(r.initialCredits); bRes.u64(r.totalMintedCredits); bRes.u64(r.burnedCredits);
  const resourcesRoot = nodeHashDomain("wc:v1:resources", bRes.finish());

  const systemsRoot = nodeHashDomain("wc:v1:systems", systemsBytes);
  const placementRoot = nodeHashDomain("wc:v1:placement", placementBytes);

  const bBlobs = new Writer();
  bBlobs.u32(world.blobs.length);
  for (const b of world.blobs) {
    bBlobs.u64(b.blobId); bBlobs.u64(b.entityId); bBlobs.u8(b.kind);
    bBlobs.u32(b.byteLen); bBlobs.fixed(b.digest, 32);
    bBlobs.u64(b.publisherEntity); bBlobs.u64(b.committedHeight);
  }
  const blobsRoot = nodeHashDomain("wc:v1:blobs", bBlobs.finish());

  const bCh = new Writer();
  bCh.u32(world.channels.length);
  for (const c of world.channels) {
    bCh.fixed(c.channelId, 32); bCh.u64(c.entityId);
    bCh.fixed(c.seat0, 32); bCh.fixed(c.seat1, 32); bCh.fixed(c.hub, 32);
    bCh.u64(c.mapBlobId); bCh.u64(c.stake); bCh.u64(c.openHeight); bCh.u64(c.deadlineHeight);
    bCh.u8(c.status); bCh.u64(c.challengeUntil); bCh.u8(c.winner);
    bCh.u32(c.score0); bCh.u32(c.score1); bCh.u16(c.finalTick); bCh.fixed(c.logDigest, 32);
  }
  const channelsRoot = nodeHashDomain("wc:v1:channels", bCh.finish());

  const bEv = new Writer();
  bEv.u32(world.events.length);
  for (const e of world.events) {
    bEv.u32(e.seq); bEv.u8(e.kind); bEv.u64(e.height);
    bEv.u64(e.entityId); bEv.fixed(e.refId, 32); bEv.u64(e.a); bEv.u64(e.b);
  }
  const eventRoot = nodeHashDomain("wc:v1:events", bEv.finish());

  const comb = new Writer(256);
  for (const sr of [entitiesRoot, componentsRoot, resourcesRoot, systemsRoot, placementRoot, blobsRoot, channelsRoot, eventRoot]) {
    comb.fixed(sr, 32);
  }
  const stateRoot = nodeHashDomain("wc:v1:state_root", comb.finish());

  return {
    entitiesRoot, componentsRoot, resourcesRoot, systemsRoot,
    placementRoot, blobsRoot, channelsRoot, eventRoot, stateRoot,
  };
}

function assertRootsMatch(actual, expected, label) {
  for (const k of Object.keys(expected)) {
    assert.equal(toHex(actual[k]), toHex(expected[k]), `${label}: mismatch on ${k}`);
  }
}

// Independent pure-JS Gem Rush reference oracle for differential verification against Blood world.wasm.
class JsGemRushOracle {
  constructor(channelId, mapBytes) {
    const r = new Reader(mapBytes);
    assert.equal(new TextDecoder().decode(r.fixed(4)), "WCM1");
    this.channelId = channelId;
    this.width = r.u8();
    this.height = r.u8();
    this.maxTicks = r.u16();
    this.p0X = r.u8();
    this.p0Y = r.u8();
    this.p1X = r.u8();
    this.p1Y = r.u8();
    this.tiles = Array.from(r.fixed(this.width * this.height));
    this.tick = 0;
    this.p0Score = 0;
    this.p1Score = 0;
    this.gemsRemaining = this.tiles.filter((t) => t === 2 || t === 3).length;
    this.finished = false;
    this.winner = 255;
  }

  _tryMove(x, y, act) {
    let nx = x, ny = y;
    if (act === 1 && y > 0) ny = y - 1;
    else if (act === 2 && y + 1 < this.height) ny = y + 1;
    else if (act === 3 && x > 0) nx = x - 1;
    else if (act === 4 && x + 1 < this.width) nx = x + 1;
    if (this.tiles[ny * this.width + nx] === 1) return [x, y];
    return [nx, ny];
  }

  step(p0Act, p1Act) {
    const [nx0, ny0] = this._tryMove(this.p0X, this.p0Y, p0Act);
    const [nx1, ny1] = this._tryMove(this.p1X, this.p1Y, p1Act);
    const same = nx0 === nx1 && ny0 === ny1;
    const swap = nx0 === this.p1X && ny0 === this.p1Y && nx1 === this.p0X && ny1 === this.p0Y;
    if (!same && !swap) {
      this.p0X = nx0; this.p0Y = ny0;
      this.p1X = nx1; this.p1Y = ny1;
    }
    const i0 = this.p0Y * this.width + this.p0X;
    if (this.tiles[i0] === 2) { this.p0Score += 10; this.tiles[i0] = 0; this.gemsRemaining--; }
    else if (this.tiles[i0] === 3) { this.p0Score += 25; this.tiles[i0] = 0; this.gemsRemaining--; }
    const i1 = this.p1Y * this.width + this.p1X;
    if (this.tiles[i1] === 2) { this.p1Score += 10; this.tiles[i1] = 0; this.gemsRemaining--; }
    else if (this.tiles[i1] === 3) { this.p1Score += 25; this.tiles[i1] = 0; this.gemsRemaining--; }
    this.tick++;
    if (this.maxTicks >= 4 && this.tick === Math.floor(this.maxTicks / 2)) {
      const w = new Writer(34);
      w.fixed(this.channelId, 32);
      w.u16(this.tick);
      const h = nodeHashDomain("wc:v1:bonus_gem", w.finish());
      const start = (h[0] | (h[1] << 8)) % this.tiles.length;
      for (let off = 0; off < this.tiles.length; off++) {
        const cell = (start + off) % this.tiles.length;
        if (cell !== i0 && cell !== i1 && this.tiles[cell] === 0) {
          this.tiles[cell] = 3;
          this.gemsRemaining++;
          break;
        }
      }
    }
    if (this.tick >= this.maxTicks || this.gemsRemaining === 0) {
      this.finished = true;
      this.winner = this.p0Score > this.p1Score ? 0 : this.p1Score > this.p0Score ? 1 : 2;
    }
  }
}

// Deterministic xorshift32 PRNG for reproducible fuzzing and network fault simulation
function makeRng(seed) {
  let x = seed >>> 0;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 0x100000000;
  };
}

function signTx(wasm, chainId, seed, tx) {
  const payload = wasm.signingPayloadTx(chainId, tx);
  return { ...tx, sig: wasm.ed25519Sign(seed, payload) };
}

function makeSignedTickWithWasm(wasm, chainId, matchBytes, s0Seed, s1Seed, hubSeed, p0Act, p1Act) {
  const st = decodeMatchState(matchBytes);
  const tick = st.tick + 1;
  const prev = st.prevTickHash;
  const p0HasSig = p0Act !== ACT.STAY;
  const p0Sig = p0HasSig
    ? wasm.ed25519Sign(s0Seed, wasm.signingPayloadPlayerInput(chainId, st.channelId, tick, prev, 0, p0Act))
    : ZERO64;
  const p1HasSig = p1Act !== ACT.STAY;
  const p1Sig = p1HasSig
    ? wasm.ed25519Sign(s1Seed, wasm.signingPayloadPlayerInput(chainId, st.channelId, tick, prev, 1, p1Act))
    : ZERO64;
  const stepped = wasm.channelStep(matchBytes, p0Act, p1Act);
  const hubSig = wasm.ed25519Sign(
    hubSeed,
    wasm.signingPayloadHubTick(chainId, st.channelId, tick, prev, p0Act, p1Act, stepped.channelRoot),
  );
  const signedTick = {
    tick, prevTickHash: prev,
    p0Action: p0Act, p0HasSig, p0Sig,
    p1Action: p1Act, p1HasSig, p1Sig,
    claimedChannelRoot: stepped.channelRoot, hubSig,
  };
  const verified = wasm.channelVerifyTick(chainId, matchBytes, signedTick);
  return { signedTick, matchBytes: verified.matchBytes, channelRoot: verified.channelRoot };
}

const results = [];
async function runGate(name, fn) {
  const t0 = performance.now();
  await fn();
  const ms = (performance.now() - t0).toFixed(1);
  console.log(`  PASS  ${name} (${ms} ms)`);
  results.push({ name, ms });
}

const wasmBytes = fs.readFileSync(WASM_PATH);
const wasm = await WorldWasm.fromBytes(wasmBytes, { freshPerCall: false });
const wasmFresh = await WorldWasm.fromBytes(wasmBytes, { expectedDigest: wasm.wasmDigest, freshPerCall: true });

console.log(`Worldchain (Anomaly Blood 0.0.19 WASM · Neon) Integration & Verification Suite`);
console.log(`  world.wasm: ${wasmBytes.length} bytes, sha256=${toHex(wasm.wasmDigest)}`);

// ============================================================================
// GATE 1: Freestanding WASM Boundary, Crypto Parity, Fresh Instance, Timing
// ============================================================================
await runGate("Gate 1: WASM import-free boundary, RFC 8032 / node:crypto parity, fresh-instance determinism", async () => {
  const mod = new WebAssembly.Module(wasmBytes);
  assert.deepEqual(WebAssembly.Module.imports(mod), [], "WASM must have zero host imports");

  // SHA-256 parity
  for (const s of ["", "abc", "worldchain-neon-blood-0.0.19", "x".repeat(1024)]) {
    const got = wasm.sha256(new TextEncoder().encode(s));
    const exp = new Uint8Array(crypto.createHash("sha256").update(s).digest());
    assert.deepEqual(got, exp);
  }

  // Ed25519 RFC 8032 vector 1 + node:crypto cross-check
  const seed = fromHex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60");
  const pk = wasmFresh.ed25519Public(seed);
  assert.equal(toHex(pk), "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
  const sigEmpty = wasmFresh.ed25519Sign(seed, new Uint8Array(0));
  assert.equal(
    toHex(sigEmpty),
    "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
  );
  assert.equal(wasm.ed25519Verify(pk, new Uint8Array(0), sigEmpty), true);

  // Cross-sign with node:crypto and verify in Blood WASM
  const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  const nodePriv = crypto.createPrivateKey({ key: Buffer.concat([pkcs8Prefix, Buffer.from(seed)]), format: "der", type: "pkcs8" });
  const msg = Buffer.from("cross-verify-blood-node");
  const nodeSig = new Uint8Array(crypto.sign(null, msg, nodePriv));
  assert.deepEqual(wasm.ed25519Sign(seed, msg), nodeSig);
  assert.equal(wasmFresh.ed25519Verify(pk, msg, nodeSig), true);

  // Reject malformed sig / zero pk
  const badSig = nodeSig.slice(); badSig[0] ^= 1;
  assert.equal(wasm.ed25519Verify(pk, msg, badSig), false);
  assert.equal(wasm.ed25519Verify(ZERO32, msg, ZERO64), false);

  // Wrong digest check on WorldWasm.fromBytes must reject
  const wrongDigest = wasm.wasmDigest.slice(); wrongDigest[0] ^= 1;
  await assert.rejects(() => WorldWasm.fromBytes(wasmBytes, { expectedDigest: wrongDigest }));
});

// ============================================================================
// GATE 2: Independent node:crypto 9-Root Verifier, Placement Guards & Blobs
// ============================================================================
await runGate("Gate 2: Independent node:crypto 9-root verification, placement guards, external blob checks", async () => {
  const schema = wasm.schemaExport();
  assert.deepEqual(schema.systemsRoot, nodeHashDomain("wc:v1:systems", schema.systemsBytes));
  assert.deepEqual(schema.placementRoot, nodeHashDomain("wc:v1:placement", schema.placementBytes));

  // Placement enforcement via world.wasm
  assert.equal(wasmFresh.checkWrite(COMP.LOBBY_POS, PLACEMENT.SHARED, SYS.RULES, 8), true);
  assert.equal(wasmFresh.checkWrite(COMP.BLOB_META, PLACEMENT.COMMITTED, SYS.INGRESS, 64), true);
  assert.equal(wasmFresh.checkWrite(COMP.MATCH_ENTITY, PLACEMENT.CHANNEL, SYS.CHANNEL_SIM, 128), true);
  assert.throws(() => wasm.checkWrite(COMP.LOCAL_CAMERA, PLACEMENT.SHARED, SYS.RULES, 4), (e) => e instanceof WcProtocolError && e.errorName === "PLACEMENT_VIOLATION");
  assert.throws(() => wasm.checkWrite(COMP.LOCAL_PREDICTION, PLACEMENT.CHANNEL, SYS.CHANNEL_SIM, 4), (e) => e instanceof WcProtocolError && e.errorName === "PLACEMENT_VIOLATION");
  assert.throws(() => wasm.checkWrite(COMP.MATCH_ENTITY, PLACEMENT.SHARED, SYS.CHANNEL_SIM, 16), (e) => e instanceof WcProtocolError && e.errorName === "PLACEMENT_VIOLATION");
  assert.throws(() => wasm.checkWrite(COMP.LOBBY_POS, PLACEMENT.CHANNEL, SYS.RULES, 8), (e) => e instanceof WcProtocolError && e.errorName === "PLACEMENT_VIOLATION");
  assert.throws(() => wasm.checkWrite(COMP.PLAYER_IDENTITY, PLACEMENT.SHARED, SYS.SETTLEMENT, 32), (e) => e instanceof WcProtocolError && e.errorName === "SYSTEM_NOT_PERMITTED");
  assert.throws(() => wasm.checkWrite(COMP.LOBBY_POS, PLACEMENT.SHARED, SYS.RULES, 17), (e) => e instanceof WcProtocolError && e.errorName === "SIZE_EXCEEDED");

  // External blob verification
  const mapBytes = buildDefaultArenaMap(16);
  const mapDigest = wasm.sha256(mapBytes);
  assert.equal(wasm.verifyBlob(BLOB_KIND.MAP, mapBytes.length, mapDigest, mapBytes), true);
  const badMap = mapBytes.slice(); badMap[12] ^= 1;
  assert.throws(() => wasm.verifyBlob(BLOB_KIND.MAP, mapBytes.length, mapDigest, badMap), (e) => e.errorName === "DIGEST_MISMATCH");

  const spriteBytes = buildDefaultSprite();
  const spriteDigest = wasm.sha256(spriteBytes);
  assert.equal(wasm.verifyBlob(BLOB_KIND.SPRITE, spriteBytes.length, spriteDigest, spriteBytes), true);
  const badSpr = spriteBytes.slice(); badSpr[0] = 0x58;
  assert.throws(() => wasm.verifyBlob(BLOB_KIND.SPRITE, badSpr.length, wasm.sha256(badSpr), badSpr), (e) => e.errorName === "BAD_SPRITE");

  // Independent 9-root verification across genesis + multiple L1 blocks (including Committed blob with NO external bytes!)
  const vSeed = makeSeed(1);
  const p0Seed = makeSeed(2);
  const hubSeed = makeSeed(3);
  const vPk = wasm.ed25519Public(vSeed);
  const p0Pk = wasm.ed25519Public(p0Seed);
  const hubPk = wasm.ed25519Public(hubSeed);

  const gcfg = {
    networkSalt: wasm.sha256(new TextEncoder().encode("gate2-salt")),
    wasmDigest: wasm.wasmDigest,
    validators: [vPk],
    challengeWindow: 2n,
    channelTimeout: 10n,
    initialCredits: 1000n,
  };
  let wb = wasmFresh.initWorld(gcfg);
  let wObj = decodeWorld(wb);
  assertRootsMatch(wasm.worldRoots(wb), independentComputeStateRoots(wObj, schema.systemsBytes, schema.placementBytes), "genesis");

  const cid = wObj.res.chainId;
  // Block 1: register player + hub + commit external sprite digest whose bytes NEVER exist anywhere!
  const missingBlobDigest = wasm.sha256(new TextEncoder().encode("never-downloaded-external-sprite"));
  const b1 = wasmFresh.applyBlock(wb, 1n, 1n, [
    signTx(wasm, cid, p0Seed, { type: TX.REGISTER_PLAYER, pubkey: p0Pk, name: "alice", spriteBlobId: 0n, sig: ZERO64 }),
    signTx(wasm, cid, hubSeed, { type: TX.REGISTER_HUB, pubkey: hubPk, nonce: 0n, bondAmount: 2000n, sig: ZERO64 }),
    signTx(wasm, cid, p0Seed, { type: TX.COMMIT_BLOB, pubkey: p0Pk, nonce: 0n, kind: BLOB_KIND.SPRITE, byteLen: 82, digest: missingBlobDigest, sig: ZERO64 }),
    signTx(wasm, cid, p0Seed, { type: TX.LOBBY_MOVE, pubkey: p0Pk, nonce: 1n, dx: 2, dy: -1, spriteBlobId: 1n, sig: ZERO64 }),
  ]);
  wb = b1.worldBytes;
  wObj = decodeWorld(wb);
  assertRootsMatch(b1.roots, independentComputeStateRoots(wObj, schema.systemsBytes, schema.placementBytes), "block 1");
  assert.equal(wObj.events.length, 4);
});

// ============================================================================
// GATE 3: Differential Gem Rush Oracle (Blood WASM vs JS) + Seeded Codec Fuzz
// ============================================================================
await runGate("Gate 3: Differential Gem Rush (25 seeded matches Blood WASM vs JS oracle) + 200 codec fuzz inputs", async () => {
  const rng = makeRng(0xdecafbad);
  const mapBytes = buildDefaultArenaMap(32);

  for (let game = 0; game < 25; game++) {
    const chId = wasm.sha256(new TextEncoder().encode(`diff-game-${game}`));
    const s0 = wasm.ed25519Public(makeSeed(10 + game));
    const s1 = wasm.ed25519Public(makeSeed(50 + game));
    const hub = wasm.ed25519Public(makeSeed(99));

    let { matchBytes } = wasm.channelInit(chId, s0, s1, hub, mapBytes);
    const oracle = new JsGemRushOracle(chId, mapBytes);

    while (!oracle.finished) {
      const a0 = Math.floor(rng() * 5);
      const a1 = Math.floor(rng() * 5);
      const res = wasm.channelStep(matchBytes, a0, a1);
      matchBytes = res.matchBytes;
      oracle.step(a0, a1);
      const st = decodeMatchState(matchBytes);
      assert.equal(st.tick, oracle.tick);
      assert.equal(st.p0X, oracle.p0X);
      assert.equal(st.p0Y, oracle.p0Y);
      assert.equal(st.p0Score, oracle.p0Score);
      assert.equal(st.p1X, oracle.p1X);
      assert.equal(st.p1Y, oracle.p1Y);
      assert.equal(st.p1Score, oracle.p1Score);
      assert.equal(st.gemsRemaining, oracle.gemsRemaining);
      assert.equal(st.finished, oracle.finished);
      assert.equal(st.winner, oracle.winner);
      assert.deepEqual(Array.from(st.tiles), oracle.tiles);
    }
  }

  // Seeded codec fuzzing: 200 malformed/truncated/mutated requests must return clean WcProtocolError, ZERO traps!
  let cleanRejections = 0;
  for (let i = 0; i < 200; i++) {
    const len = 1 + Math.floor(rng() * 120);
    const buf = new Uint8Array(len);
    buf[0] = 1 + Math.floor(rng() * 22); // mix valid and invalid opcodes
    for (let j = 1; j < len; j++) buf[j] = Math.floor(rng() * 256);
    try {
      wasm.callRaw(buf, 512);
    } catch (err) {
      assert.ok(err instanceof WcProtocolError, `expected WcProtocolError on fuzz #${i}, got ${err}`);
      cleanRejections++;
    }
  }
  assert.ok(cleanRejections > 180, `expected >180 clean rejections, got ${cleanRejections}`);
});

// ============================================================================
// GATE 4: Channel Lifecycle, Lock Race, Hub-Loss Direct Settle, Faults, Timeout
// ============================================================================
await runGate("Gate 4: Channel lock race, hub-loss direct settlement, bad-root & equivocation slashing, timeout", async () => {
  const vSeeds = [makeSeed(1), makeSeed(2), makeSeed(3), makeSeed(4)];
  const vPks = vSeeds.map((s) => wasm.ed25519Public(s));
  const p0Seed = makeSeed(10); const p0Pk = wasm.ed25519Public(p0Seed);
  const p1Seed = makeSeed(11); const p1Pk = wasm.ed25519Public(p1Seed);
  const p2Seed = makeSeed(12); const p2Pk = wasm.ed25519Public(p2Seed);
  const hubSeed = makeSeed(20); const hubPk = wasm.ed25519Public(hubSeed);

  const gcfg = {
    networkSalt: wasm.sha256(new TextEncoder().encode("gate4-salt")),
    wasmDigest: wasm.wasmDigest,
    validators: vPks,
    challengeWindow: 3n,
    channelTimeout: 6n,
    initialCredits: 1000n,
  };
  const cluster = new ValidatorCluster({ wasm: wasmFresh, genesisCfg: gcfg, seeds: vSeeds });
  const hub = new OperatorHub({ wasm: wasmFresh, hubSeed, cluster });
  const cid = cluster.chainId();

  const mapBytes = buildDefaultArenaMap(20);
  const mapDigest = wasm.sha256(mapBytes);
  hub.registerBlobBytes(1, BLOB_KIND.MAP, mapBytes);

  cluster.submitTx(signTx(wasm, cid, p0Seed, { type: TX.REGISTER_PLAYER, pubkey: p0Pk, name: "p0", spriteBlobId: 0n, sig: ZERO64 }));
  cluster.submitTx(signTx(wasm, cid, p1Seed, { type: TX.REGISTER_PLAYER, pubkey: p1Pk, name: "p1", spriteBlobId: 0n, sig: ZERO64 }));
  cluster.submitTx(signTx(wasm, cid, p2Seed, { type: TX.REGISTER_PLAYER, pubkey: p2Pk, name: "p2", spriteBlobId: 0n, sig: ZERO64 }));
  cluster.submitTx(signTx(wasm, cid, hubSeed, { type: TX.REGISTER_HUB, pubkey: hubPk, nonce: 0n, bondAmount: 2000n, sig: ZERO64 }));
  cluster.stepEpoch();

  cluster.submitTx(signTx(wasm, cid, hubSeed, {
    type: TX.COMMIT_BLOB, pubkey: hubPk, nonce: 0n, kind: BLOB_KIND.MAP,
    byteLen: mapBytes.length, digest: mapDigest, sig: ZERO64,
  }));
  cluster.stepEpoch();

  // Open channel #1 between p0 & p1
  function makeOpenTx(s0Seed, s1Seed, nonce0, nonce1, hubNonce, stake = 100n) {
    const tx = {
      type: TX.OPEN_CHANNEL,
      seat0: wasm.ed25519Public(s0Seed),
      seat1: wasm.ed25519Public(s1Seed),
      hub: hubPk,
      mapBlobId: 1n,
      stake,
      nonce0, nonce1, hubNonce,
      sig0: ZERO64, sig1: ZERO64, hubSig: ZERO64,
    };
    const p = wasm.signingPayloadTx(cid, tx);
    tx.sig0 = wasm.ed25519Sign(s0Seed, p);
    tx.sig1 = wasm.ed25519Sign(s1Seed, p);
    tx.hubSig = hub.signOpenChannel(cid, tx);
    return tx;
  }

  cluster.submitTx(makeOpenTx(p0Seed, p1Seed, 0n, 0n, 1n, 100n));
  cluster.stepEpoch();

  // Lock race: p0 cannot join a second match with p2 while locked!
  const raceTx = makeOpenTx(p0Seed, p2Seed, 1n, 0n, 2n, 100n);
  assert.throws(() => cluster.submitTx(raceTx), (e) => e.errorName === "SEAT_LOCKED");

  // Play a full 20-tick match via hub, saving every tick on player 1's side!
  const ch1 = cluster.nodes[0].headWorld().channels[0];
  const session = hub.startSession({ channelId: ch1.channelId, seat0: p0Pk, seat1: p1Pk, mapBlobId: 1n });
  const player1SavedTicks = [];
  let player1MatchBytes = wasm.channelInit(ch1.channelId, p0Pk, p1Pk, hubPk, mapBytes).matchBytes;

  // Move p0 right/down to grab gems; leave p1 mostly staying (missing inputs = no-op!)
  const p0Moves = [ACT.RIGHT, ACT.DOWN, ACT.RIGHT, ACT.RIGHT, ACT.DOWN, ACT.DOWN, ACT.RIGHT, ACT.DOWN];
  let tickIdx = 0;
  // Turn hub offline right before auto-settle after last tick? Better: play ticks, turn hub offline on last tick!
  while (true) {
    const st = decodeMatchState(session.matchBytes);
    if (st.finished) break;
    const act0 = p0Moves[tickIdx] ?? ACT.STAY;
    if (act0 !== ACT.STAY) {
      const m0 = wasm.signingPayloadPlayerInput(cid, ch1.channelId, st.tick + 1, st.prevTickHash, 0, act0);
      hub.submitPlayerInput({
        channelIdHex: session.channelIdHex, seat: 0, tick: st.tick + 1,
        prevTickHashHex: toHex(st.prevTickHash), action: act0, sigHex: toHex(wasm.ed25519Sign(p0Seed, m0)),
      });
    }
    // Simulate hub going offline right after signing the final tick (refusing to settle!)
    if (st.tick + 1 === st.maxTicks) {
      // Prevent auto-settle by marking settledSubmitted = true then turning hub offline
      session.settledSubmitted = true;
    }
    const res = hub.advanceTick(session.channelIdHex);
    const ver = wasm.channelVerifyTick(cid, player1MatchBytes, res.signedTick);
    player1MatchBytes = ver.matchBytes;
    player1SavedTicks.push(res.signedTick);
    tickIdx++;
  }
  hub.faultMode = "offline";
  const finalMatch = decodeMatchState(player1MatchBytes);
  assert.equal(finalMatch.finished, true);
  assert.ok(finalMatch.p0Score > finalMatch.p1Score);

  // Measure on-chain settlement replay speed in Blood WASM!
  const tickLogBytes = encodeTickLog(player1SavedTicks);
  const tReplay0 = performance.now();
  const replayed = wasmFresh.channelReplay(cid, ch1.channelId, p0Pk, p1Pk, hubPk, mapBytes, tickLogBytes);
  const replayMs = performance.now() - tReplay0;
  assert.equal(toHex(wasm.channelRoot(replayed.matchBytes)), toHex(wasm.channelRoot(player1MatchBytes)));
  console.log(`    (info) 20-tick full channel Ed25519+ECS replay in fresh WASM: ${replayMs.toFixed(2)} ms`);

  // Tampered tick log must be rejected by L1!
  const badLog = tickLogBytes.slice(); badLog[badLog.length - 1] ^= 1;
  assert.throws(() => cluster.submitTx(signTx(wasm, cid, p1Seed, {
    type: TX.SUBMIT_SETTLEMENT, submitter: p1Pk, nonce: 1n, channelId: ch1.channelId,
    mapBytes, tickLogBytes: badLog, sig: ZERO64,
  })), (e) => e instanceof WcProtocolError);

  // Player 1 submits DIRECT settlement bypassing the offline hub!
  cluster.submitTx(signTx(wasm, cid, p1Seed, {
    type: TX.SUBMIT_SETTLEMENT, submitter: p1Pk, nonce: 1n, channelId: ch1.channelId,
    mapBytes, tickLogBytes, sig: ZERO64,
  }));
  cluster.stepEpoch();
  assert.equal(cluster.nodes[0].headWorld().channels[0].status, 1); // PendingSettle

  // Advance challengeWindow (3) blocks -> auto-finalizes in SYS_SETTLEMENT!
  cluster.stepEpoch();
  cluster.stepEpoch();
  cluster.stepEpoch();
  const wSettled = cluster.nodes[0].headWorld();
  assert.equal(wSettled.channels[0].status, 2); // Settled
  assert.equal(wSettled.players[0].hasLock, false);
  assert.equal(wSettled.players[1].hasLock, false);
  assert.equal(wSettled.players[0].credits, 1100n);
  assert.equal(wSettled.players[1].credits, 900n);
  assert.equal(wSettled.hubs[0].bondBalance, 2000n);
  assert.equal(wSettled.hubs[0].settledCount, 1);

  // Channel #2: bring hub back, inject bad-root fault -> player slashes hub reserve!
  hub.faultMode = "normal";
  cluster.submitTx(makeOpenTx(p0Seed, p1Seed, 1n, 2n, 2n, 100n));
  cluster.stepEpoch();
  const ch2 = cluster.nodes[0].headWorld().channels.find((c) => c.status === 0);
  const s2 = hub.startSession({ channelId: ch2.channelId, seat0: p0Pk, seat1: p1Pk, mapBlobId: 1n });
  const t1 = hub.advanceTick(s2.channelIdHex);
  hub.faultMode = "bad-root";
  const badRes = hub.advanceTick(s2.channelIdHex);
  // Build BadTransition proof (map + [t1] + badRes.signedTick)
  const badProof = new Writer();
  badProof.vec(mapBytes);
  badProof.vec(encodeTickLog([t1.signedTick]));
  encodeSignedTick(badRes.signedTick, badProof);
  cluster.submitTx(signTx(wasm, cid, p0Seed, {
    type: TX.SUBMIT_FAULT, submitter: p0Pk, nonce: 2n, channelId: ch2.channelId,
    faultKind: FAULT.BAD_TRANSITION, proofBytes: badProof.finish(), sig: ZERO64,
  }));
  cluster.stepEpoch();
  const wFaulted = cluster.nodes[0].headWorld();
  assert.equal(wFaulted.hubs[0].faultCount, 1);
  assert.equal(wFaulted.hubs[0].bondBalance, 1800n); // slashed 200!
  assert.equal(wFaulted.players[0].credits, 1200n); // +100 compensation from hub!
  assert.equal(wFaulted.players[1].credits, 1000n); // +100 compensation from hub!

  // Channel #3: open and let it time out after channelTimeout (6) blocks!
  hub.faultMode = "normal";
  cluster.submitTx(makeOpenTx(p0Seed, p1Seed, 3n, 3n, 3n, 50n));
  cluster.stepEpoch();
  for (let i = 0; i < 6; i++) cluster.stepEpoch();
  const wTimed = cluster.nodes[0].headWorld();
  assert.equal(wTimed.hubs[0].cancelledCount, 1);
  assert.equal(wTimed.hubs[0].bondBalance, 1700n); // slashed 100!
  assert.equal(wTimed.players[0].hasLock, false);
  assert.equal(wTimed.players[1].hasLock, false);

  // Follower matches validator 0 stateRoot identically!
  assert.equal(toHex(cluster.follower.headRoots().stateRoot), toHex(cluster.nodes[0].headRoots().stateRoot));
});

// ============================================================================
// GATE 5: 4-Validator Streamlet Partition/Drop/Crash + 1 Equivocator Safety
//         & 2-Equivocator Control Test
// ============================================================================
await runGate("Gate 5: 4-validator Streamlet under partition/drop/crash + 1 Byzantine equivocator & 2-equivocator control", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wc-gate5-"));
  const rng = makeRng(0x51a3b7c9);
  const seeds = [makeSeed(301), makeSeed(302), makeSeed(303), makeSeed(304)];
  const pks = seeds.map((s) => wasm.ed25519Public(s));
  const gcfg = {
    networkSalt: wasm.sha256(new TextEncoder().encode("gate5-streamlet")),
    wasmDigest: wasm.wasmDigest,
    validators: pks,
    challengeWindow: 2n,
    channelTimeout: 10n,
    initialCredits: 1000n,
  };

  // Nodes 0, 1, 2 are honest; Node 3 is Byzantine (equivocates when leader and double-votes!)
  let honest = [0, 1, 2].map((i) => new ValidatorNode({
    wasm: wasmFresh, genesisCfg: gcfg, myIdx: i, seed: seeds[i], journalPath: path.join(tmpDir, `v${i}.wcj`),
  }));
  const cid = honest[0].state().chainId;

  const allBlocks = new Map(); // blockHashHex -> blockBytes
  const allVotes = [];

  // Track finalized hashes per height across ALL honest nodes -> MUST NEVER CONFLICT!
  const globalFinalizedByHeight = new Map();
  function checkSafety() {
    for (const n of honest) {
      const st = n.state();
      assert.equal(st.halted, false, `honest node ${n.myIdx} unexpectedly halted`);
      for (const b of st.blocks) {
        if (!b.finalized) continue;
        const hHex = toHex(b.blockHash);
        const prev = globalFinalizedByHeight.get(b.height);
        if (prev) {
          assert.equal(hHex, prev, `SAFETY VIOLATION at height ${b.height}!`);
        } else {
          globalFinalizedByHeight.set(b.height, hHex);
        }
      }
    }
  }

  // Helper to sync missing ancestors/votes to a node
  function syncNode(n, subsetBlocks, subsetVotes) {
    // Sort blocks by height ascending so parents arrive before children
    const ordered = [...subsetBlocks].sort((a, b) => Number(decodeBlock(a).height - decodeBlock(b).height));
    for (const bb of ordered) {
      try { n.onProposal(bb); } catch { /* ignore if parent missing or duplicate */ }
    }
    for (const v of subsetVotes) {
      try { n.onVote(v); } catch { /* ignore */ }
    }
  }

  // Run 14 epochs:
  //   - Epochs 1..4: healthy with 20% random drop + Byzantine node 3 double-voting
  //   - Epochs 5..8: 2-vs-1 partition ({0,1} vs {2}) -> neither partition has 3 honest votes, Byzantine node 3 tries to split!
  //   - Epoch 9: crash & restart honest node 1 from its fsync journal!
  //   - Epochs 10..14: partition healed, sync all messages, honest nodes finalize cleanly!
  let sawEquivocation = false;
  for (let ep = 1n; ep <= 14n; ep++) {
    const leader = wasm.leaderForEpoch(cid, 4, ep);
    const inPartition = ep >= 5n && ep <= 8n;

    if (ep === 9n) {
      // Crash and cold-restart node 1 from disk journal!
      const beforeRoot = toHex(honest[1].headRoots().stateRoot);
      const beforeFin = honest[1].state().finalizedHeight;
      honest[1] = new ValidatorNode({
        wasm: wasmFresh, genesisCfg: gcfg, myIdx: 1, seed: seeds[1], journalPath: path.join(tmpDir, `v1.wcj`),
      });
      assert.equal(toHex(honest[1].headRoots().stateRoot), beforeRoot);
      assert.equal(honest[1].state().finalizedHeight, beforeFin);
    }

    // Determine who proposes
    const proposedThisEpoch = [];
    if (leader < 3) {
      const bb = honest[leader].tryBuildProposal(ep);
      if (bb) proposedThisEpoch.push(bb);
    } else {
      // Byzantine leader 3 crafts TWO conflicting proposals in the same epoch!
      const pA = makeSeed(400 + Number(ep));
      const pB = makeSeed(500 + Number(ep));
      for (const pSeed of [pA, pB]) {
        const fakeNode = new ValidatorNode({ wasm, genesisCfg: gcfg, myIdx: 3, seed: seeds[3] });
        syncNode(fakeNode, Array.from(allBlocks.values()), allVotes);
        fakeNode.submitTx(signTx(wasm, cid, pSeed, {
          type: TX.REGISTER_PLAYER, pubkey: wasm.ed25519Public(pSeed), name: `byz${ep}`, spriteBlobId: 0n, sig: ZERO64,
        }));
        const bb = fakeNode.tryBuildProposal(ep);
        if (bb) proposedThisEpoch.push(bb);
      }
    }

    for (const bb of proposedThisEpoch) allBlocks.set(toHex(wasm.blockHash(bb)), bb);

    // Deliver proposals respecting partition and 20% random drop during epochs 1..4
    const epochVotes = [];
    for (let idx = 0; idx < 3; idx++) {
      const n = honest[idx];
      for (let pIdx = 0; pIdx < proposedThisEpoch.length; pIdx++) {
        if (inPartition && ((idx < 2 && pIdx === 1) || (idx === 2 && pIdx === 0))) continue;
        if (!inPartition && ep <= 4n && rng() < 0.15) continue;
        try {
          const res = n.onProposal(proposedThisEpoch[pIdx]);
          epochVotes.push(...res.outboundVotes);
          if (res.actions.some((a) => a.kind === CONS_ACT.EQUIVOCATION)) sawEquivocation = true;
        } catch {
          // ignore if parent not yet delivered to this node
        }
      }
    }
    // Byzantine validator 3 equivocates by voting for EVERY proposal in this epoch!
    for (const bb of proposedThisEpoch) {
      const bh = wasm.blockHash(bb);
      const vp = wasm.signingPayloadVote(cid, ep, bh, 3);
      epochVotes.push({ chainId: cid, epoch: ep, blockHash: bh, voterIdx: 3, sig: wasm.ed25519Sign(seeds[3], vp) });
    }
    allVotes.push(...epochVotes);

    // Deliver votes (with partition isolation during 5..8, full heal sync during 10..14)
    if (ep >= 10n) {
      for (const n of honest) {
        syncNode(n, Array.from(allBlocks.values()), allVotes);
        if (n.state().equivocations.length > 0) sawEquivocation = true;
      }
    } else {
      for (let idx = 0; idx < 3; idx++) {
        for (const v of epochVotes) {
          if (inPartition && ((idx < 2 && v.voterIdx === 2) || (idx === 2 && v.voterIdx < 2))) continue;
          try {
            const res = honest[idx].onVote(v);
            if (res.actions.some((a) => a.kind === CONS_ACT.EQUIVOCATION)) sawEquivocation = true;
          } catch {
            // ignore
          }
        }
      }
    }
    checkSafety();
  }

  // Final heal sync across all 3 honest validators
  for (const n of honest) syncNode(n, Array.from(allBlocks.values()), allVotes);
  checkSafety();

  assert.ok(honest[0].state().finalizedHeight >= 3n, `expected finalizedHeight >= 3, got ${honest[0].state().finalizedHeight}`);
  assert.equal(toHex(honest[0].state().finalizedHash), toHex(honest[1].state().finalizedHash));
  assert.equal(toHex(honest[1].state().finalizedHash), toHex(honest[2].state().finalizedHash));
  assert.equal(sawEquivocation, true, "expected honest validators to detect Byzantine equivocation");

  // 2-Equivocator Control Test (2 > f=1) via Blood world.wasm:
  // Confirm two conflicting 3-chains CAN finalize on opposite sides and trigger ERR_FINALITY_CONFLICT halt on observer!
  let brA = wasm.consensusInit(gcfg, 0);
  let brB = wasm.consensusInit(gcfg, 1);
  let obs = wasm.consensusInit(gcfg, 255);
  const pForkA = makeSeed(551);
  const pForkB = makeSeed(552);
  const txForkA = signTx(wasm, cid, pForkA, { type: TX.REGISTER_PLAYER, pubkey: wasm.ed25519Public(pForkA), name: "forkA", spriteBlobId: 0n, sig: ZERO64 });
  const txForkB = signTx(wasm, cid, pForkB, { type: TX.REGISTER_PLAYER, pubkey: wasm.ed25519Public(pForkB), name: "forkB", spriteBlobId: 0n, sig: ZERO64 });
  const chainA = [];
  const chainB = [];
  for (let ep = 1n; ep <= 3n; ep++) {
    const leader = wasm.leaderForEpoch(cid, 4, ep);
    // Patch myIdx=leader via temporary consensus states by building proposals on cloned states:
    // Actually: decode & re-encode? Even simpler: keep leader-indexed copies of A & B!
    const tmpA = new ValidatorNode({ wasm, genesisCfg: gcfg, myIdx: leader, seed: seeds[leader] });
    for (const item of chainA) {
      tmpA.onProposal(item.blk);
      for (const v of item.votes) tmpA.onVote(v);
    }
    if (ep === 1n) tmpA.submitTx(txForkA);
    const blkA = tmpA.tryBuildProposal(ep);
    const ha = wasm.blockHash(blkA);
    const votesA = [0, 2, 3].map((vi) => ({
      chainId: cid, epoch: ep, blockHash: ha, voterIdx: vi,
      sig: wasm.ed25519Sign(seeds[vi], wasm.signingPayloadVote(cid, ep, ha, vi)),
    }));
    brA = wasm.consensusStep(brA, encodeEventOnProposal(blkA)).consensusBytes;
    for (const v of votesA) brA = wasm.consensusStep(brA, encodeEventOnVote(v)).consensusBytes;
    chainA.push({ blk: blkA, votes: votesA });

    const tmpB = new ValidatorNode({ wasm, genesisCfg: gcfg, myIdx: leader, seed: seeds[leader] });
    for (const item of chainB) {
      tmpB.onProposal(item.blk);
      for (const v of item.votes) tmpB.onVote(v);
    }
    if (ep === 1n) tmpB.submitTx(txForkB);
    const blkB = tmpB.tryBuildProposal(ep);
    const hb = wasm.blockHash(blkB);
    assert.notEqual(toHex(ha), toHex(hb));
    const votesB = [1, 2, 3].map((vi) => ({
      chainId: cid, epoch: ep, blockHash: hb, voterIdx: vi,
      sig: wasm.ed25519Sign(seeds[vi], wasm.signingPayloadVote(cid, ep, hb, vi)),
    }));
    brB = wasm.consensusStep(brB, encodeEventOnProposal(blkB)).consensusBytes;
    for (const v of votesB) brB = wasm.consensusStep(brB, encodeEventOnVote(v)).consensusBytes;
    chainB.push({ blk: blkB, votes: votesB });
  }
  const stA = decodeConsensusState(brA);
  const stB = decodeConsensusState(brB);
  assert.equal(stA.finalizedHeight, 2n);
  assert.equal(stB.finalizedHeight, 2n);
  assert.notEqual(toHex(stA.finalizedHash), toHex(stB.finalizedHash));
  // Feed both conflicting 3-chains to observer -> MUST halt with ERR_FINALITY_CONFLICT (48)!
  for (const item of chainA) {
    obs = wasm.consensusStep(obs, encodeEventOnProposal(item.blk)).consensusBytes;
    for (const v of item.votes) obs = wasm.consensusStep(obs, encodeEventOnVote(v)).consensusBytes;
  }
  let haltedConflict = false;
  for (const item of chainB) {
    if (decodeConsensusState(obs).halted) break;
    obs = wasm.consensusStep(obs, encodeEventOnProposal(item.blk)).consensusBytes;
    for (const v of item.votes) {
      if (decodeConsensusState(obs).halted) break;
      const step = wasm.consensusStep(obs, encodeEventOnVote(v));
      obs = step.consensusBytes;
      if (step.actions.some((a) => a.kind === CONS_ACT.HALT_CORRUPT && a.reasonCode === 48)) {
        haltedConflict = true;
      }
    }
  }
  const obsSt = decodeConsensusState(obs);
  assert.equal(obsSt.halted, true);
  assert.equal(obsSt.haltReason, 48);
  assert.equal(haltedConflict, true);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ============================================================================
// GATE 6: Durable fsync Journal Kill-at-Every-Write-Point & Corruption Halt
// ============================================================================
await runGate("Gate 6: fsync journal kill-at-every-write-point recovery, mid-log corruption halt, follower restart", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wc-gate6-"));
  const vSeed = makeSeed(601);
  const pSeed = makeSeed(602);
  const gcfg = {
    networkSalt: wasm.sha256(new TextEncoder().encode("gate6-journal")),
    wasmDigest: wasm.wasmDigest,
    validators: [wasm.ed25519Public(vSeed)],
    challengeWindow: 2n,
    channelTimeout: 10n,
    initialCredits: 1000n,
  };

  const cluster = new ValidatorCluster({ wasm: wasmFresh, genesisCfg: gcfg, seeds: [vSeed], dataDir: tmpDir });
  const cid = cluster.chainId();
  cluster.submitTx(signTx(wasm, cid, pSeed, {
    type: TX.REGISTER_PLAYER, pubkey: wasm.ed25519Public(pSeed), name: "survivor", spriteBlobId: 0n, sig: ZERO64,
  }));
  for (let i = 0; i < 5; i++) cluster.stepEpoch();

  const expectedRoot = toHex(cluster.follower.headRoots().stateRoot);
  const expectedFinHash = toHex(cluster.follower.state().finalizedHash);
  const expectedFinHeight = cluster.follower.state().finalizedHeight;
  assert.equal(expectedFinHeight, 4n);

  // Clean follower cold restart from journal reproduces exact stateRoot & finalizedHash!
  const followerPath = path.join(tmpDir, "follower.wcj");
  const restarted = new ValidatorNode({ wasm: wasmFresh, genesisCfg: gcfg, myIdx: 255, journalPath: followerPath });
  assert.equal(toHex(restarted.headRoots().stateRoot), expectedRoot);
  assert.equal(toHex(restarted.state().finalizedHash), expectedFinHash);

  // Kill-at-every-write-point simulation: take a complete journal, locate last frame start,
  // and test truncating at EVERY partial byte offset inside the last frame!
  const goodBytes = fs.readFileSync(followerPath);
  const jCheck = new DurableJournal(followerPath);
  const { frames } = jCheck.readAndRecover();
  const lastFrameOffset = frames[frames.length - 1].offset;
  const lastFrameLen = goodBytes.length - lastFrameOffset;
  assert.ok(lastFrameLen > 41);

  for (let cut = 1; cut < lastFrameLen; cut++) {
    const tornPath = path.join(tmpDir, `torn-${cut}.wcj`);
    fs.writeFileSync(tornPath, goodBytes.subarray(0, lastFrameOffset + cut));
    const tj = new DurableJournal(tornPath);
    const rec = tj.readAndRecover();
    assert.equal(rec.frames.length, frames.length - 1);
    assert.equal(rec.truncatedTailBytes, cut);
    assert.equal(fs.statSync(tornPath).size, lastFrameOffset);
  }
  // Confirm replaying a recovered torn-tail journal through ValidatorNode succeeds cleanly!
  const tornNodePath = path.join(tmpDir, "torn-node.wcj");
  fs.writeFileSync(tornNodePath, goodBytes.subarray(0, lastFrameOffset + 17));
  const tornRecovered = new ValidatorNode({ wasm: wasmFresh, genesisCfg: gcfg, myIdx: 255, journalPath: tornNodePath });
  assert.ok(tornRecovered.state().maxNotarizedHeight >= 4n);

  // Mid-log 1-bit corruption MUST halt with JournalCorruptionError (never silently skip!)
  const corruptPath = path.join(tmpDir, "corrupt.wcj");
  const corruptBytes = Buffer.from(goodBytes);
  corruptBytes[frames[1].offset + 45] ^= 0x01; // flip 1 bit in frame #1 payload!
  fs.writeFileSync(corruptPath, corruptBytes);
  assert.throws(
    () => new ValidatorNode({ wasm: wasmFresh, genesisCfg: gcfg, myIdx: 255, journalPath: corruptPath }),
    (e) => e instanceof JournalCorruptionError,
  );
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ============================================================================
// GATE 7: Live HTTP + WebSocket Demo Server End-to-End Test
// ============================================================================
await runGate("Gate 7: Live HTTP/WS demo server (4 validators + hub + blob verify/fault + tx + settle)", async () => {
  const demo = await startDemoServer({ port: 0, maxTicks: 6, tickMs: 0, epochMs: 0, challengeWindow: 2n });
  try {
    const manifest = await (await fetch(`${demo.url}/api/manifest`)).json();
    const fetchedWasm = new Uint8Array(await (await fetch(`${demo.url}/world.wasm`)).arrayBuffer());
    const clientWasm = await WorldWasm.fromBytes(fetchedWasm, { expectedDigest: fromHex(manifest.wasmDigest) });
    assert.equal(manifest.validators.length, 4);

    // Fetch & verify committed map blob (id 1) and sprite blob (id 2)
    const st0 = await (await fetch(`${demo.url}/api/status`)).json();
    const mapMeta = st0.world.blobs.find((b) => b.blobId === 1);
    const sprMeta = st0.world.blobs.find((b) => b.blobId === 2);
    const mapBytes = new Uint8Array(await (await fetch(`${demo.url}/api/blobs/1`)).arrayBuffer());
    const sprBytes = new Uint8Array(await (await fetch(`${demo.url}/api/blobs/2`)).arrayBuffer());
    assert.equal(clientWasm.verifyBlob(BLOB_KIND.MAP, mapMeta.byteLen, fromHex(mapMeta.digest), mapBytes), true);
    assert.equal(clientWasm.verifyBlob(BLOB_KIND.SPRITE, sprMeta.byteLen, fromHex(sprMeta.digest), sprBytes), true);

    // Fault-inject corrupt-sprite -> client verification fails (triggers built-in sprite fallback!)
    await fetch(`${demo.url}/api/hub/fault`, { method: "POST", body: JSON.stringify({ mode: "corrupt-sprite" }) });
    const badSpr = new Uint8Array(await (await fetch(`${demo.url}/api/blobs/2`)).arrayBuffer());
    assert.throws(() => clientWasm.verifyBlob(BLOB_KIND.SPRITE, sprMeta.byteLen, fromHex(sprMeta.digest), badSpr));

    // Fault-inject corrupt-map -> client verification fails (refuses to sign OpenChannel!)
    await fetch(`${demo.url}/api/hub/fault`, { method: "POST", body: JSON.stringify({ mode: "corrupt-map" }) });
    const badMap = new Uint8Array(await (await fetch(`${demo.url}/api/blobs/1`)).arrayBuffer());
    assert.throws(() => clientWasm.verifyBlob(BLOB_KIND.MAP, mapMeta.byteLen, fromHex(mapMeta.digest), badMap));
    await fetch(`${demo.url}/api/hub/fault`, { method: "POST", body: JSON.stringify({ mode: "normal" }) });

    // Register two players over HTTP /api/tx
    const s0 = makeSeed(701); const pk0 = clientWasm.ed25519Public(s0);
    const s1 = makeSeed(702); const pk1 = clientWasm.ed25519Public(s1);
    const cid = fromHex(manifest.chainId);

    async function postTx(tx) {
      const r = await fetch(`${demo.url}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ txHex: toHex(encodeTx(tx).finish()) }),
      });
      const j = await r.json();
      assert.equal(j.ok, true, `tx failed: ${j.error}`);
      return j;
    }

    await postTx(signTx(clientWasm, cid, s0, { type: TX.REGISTER_PLAYER, pubkey: pk0, name: "web0", spriteBlobId: 2n, sig: ZERO64 }));
    await postTx(signTx(clientWasm, cid, s1, { type: TX.REGISTER_PLAYER, pubkey: pk1, name: "web1", spriteBlobId: 3n, sig: ZERO64 }));

    // Connect two live WebSocket clients (same path browsers use!) and run full 3-party OpenChannel handshake!
    const wsUrl = demo.url.replace("http://", "ws://") + "/ws";
    const connectWs = () => new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const msgs = [];
      ws.addEventListener("message", (ev) => msgs.push(JSON.parse(ev.data)));
      ws.addEventListener("open", () => resolve({ ws, msgs }));
      ws.addEventListener("error", reject);
    });
    const waitForMsg = (msgs, pred, timeoutMs = 3000) => new Promise((resolve, reject) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        const hit = msgs.find(pred);
        if (hit) { clearInterval(iv); resolve(hit); }
        else if (Date.now() - t0 > timeoutMs) { clearInterval(iv); reject(new Error("ws timeout")); }
      }, 15);
    });

    const c0 = await connectWs();
    const c1 = await connectWs();
    try {
      c0.ws.send(JSON.stringify({ type: "queue_match", pubkey: toHex(pk0), stake: 100 }));
      c1.ws.send(JSON.stringify({ type: "queue_match", pubkey: toHex(pk1), stake: 100 }));

      const req0 = await waitForMsg(c0.msgs, (m) => m.type === "open_channel_request");
      const req1 = await waitForMsg(c1.msgs, (m) => m.type === "open_channel_request");
      const openTx = {
        type: TX.OPEN_CHANNEL,
        seat0: fromHex(req0.seat0), seat1: fromHex(req0.seat1), hub: fromHex(req0.hub),
        mapBlobId: BigInt(req0.mapBlobId), stake: BigInt(req0.stake),
        nonce0: BigInt(req0.nonce0), nonce1: BigInt(req0.nonce1), hubNonce: BigInt(req0.hubNonce),
        sig0: ZERO64, sig1: ZERO64, hubSig: ZERO64,
      };
      const openPayload = clientWasm.signingPayloadTx(cid, openTx);
      c0.ws.send(JSON.stringify({ type: "open_channel_sig", handshakeId: req0.handshakeId, seat: req0.yourSeat, sig: toHex(clientWasm.ed25519Sign(s0, openPayload)) }));
      c1.ws.send(JSON.stringify({ type: "open_channel_sig", handshakeId: req1.handshakeId, seat: req1.yourSeat, sig: toHex(clientWasm.ed25519Sign(s1, openPayload)) }));

      const started = await waitForMsg(c0.msgs, (m) => m.type === "channel_started");
      const chIdHex = started.channelId;

      // Send a signed player move over live WebSocket & advance match to completion!
      const m0 = clientWasm.signingPayloadPlayerInput(cid, fromHex(chIdHex), 1, fromHex(started.state.prevTickHash), 0, ACT.RIGHT);
      c0.ws.send(JSON.stringify({
        type: "player_input", channelId: chIdHex, seat: 0, tick: 1,
        prevTickHash: started.state.prevTickHash, action: ACT.RIGHT,
        sig: toHex(clientWasm.ed25519Sign(s0, m0)),
      }));
      await new Promise((r) => setTimeout(r, 40));
      for (let i = 0; i < 6; i++) demo.hub.advanceTick(chIdHex);
      await waitForMsg(c0.msgs, (m) => m.type === "settlement_submitted");

      // Step Streamlet epochs through challenge window & 3-chain finality
      for (let i = 0; i < 6; i++) {
        await fetch(`${demo.url}/api/consensus/step`, { method: "POST" });
      }
      const finalStatus = await (await fetch(`${demo.url}/api/status`)).json();
      assert.equal(finalStatus.world.channels[0].status, "Settled");
      assert.equal(finalStatus.world.players[0].credits, 1100);
      assert.equal(finalStatus.world.players[1].credits, 900);
      assert.equal(finalStatus.consensus.finalizedHash, finalStatus.consensus.followerFinalizedHash);
    } finally {
      c0.ws.close();
      c1.ws.close();
    }
  } finally {
    await demo.close();
  }
});

console.log(`\nALL ${results.length} INTEGRATION & VERIFICATION GATES PASSED.`);
