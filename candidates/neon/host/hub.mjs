// Local-first Game Operator Hub:
// - Stores and serves externally delivered Committed blobs (maps & sprites).
// - Runs live Gem Rush channels through Blood world.wasm, collecting signed player inputs
//   and signing hash-chained HubTicks.
// - Submits final settlement to L1 (unless fault-injected offline, proving players can settle directly!).

import {
  ACT, BLOB_KIND, TX, ZERO64,
  toHex, fromHex, bytesEq, encodeTickLog, decodeMatchState,
} from "../web/codec.mjs";

export class OperatorHub {
  constructor({ wasm, hubSeed, cluster, wsServer = null }) {
    this.wasm = wasm;
    this.hubSeed = hubSeed;
    this.hubPubkey = wasm.ed25519Public(hubSeed);
    this.cluster = cluster;
    this.wsServer = wsServer;
    this.blobs = new Map(); // blobId string -> { blobId, kind, bytes, digestHex }
    this.sessions = new Map(); // channelIdHex -> session object
    this.pendingOpen = null; // matchmaking waiting player { pubkeyHex, ws, name, stake }
    this.faultMode = "normal"; // "normal" | "offline" | "corrupt-map" | "corrupt-sprite" | "bad-root" | "equivocate"
    this.timers = new Map();
  }

  registerBlobBytes(blobId, kind, bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const digest = this.wasm.sha256(u8);
    this.blobs.set(String(blobId), {
      blobId: String(blobId),
      kind,
      bytes: u8,
      digestHex: toHex(digest),
    });
  }

  getBlobBytes(blobId) {
    const rec = this.blobs.get(String(blobId));
    if (!rec) return null;
    if (this.faultMode === "corrupt-sprite" && rec.kind === BLOB_KIND.SPRITE) {
      const bad = rec.bytes.slice();
      bad[bad.length - 1] ^= 0xff;
      return bad;
    }
    if (this.faultMode === "corrupt-map" && rec.kind === BLOB_KIND.MAP) {
      const bad = rec.bytes.slice();
      bad[bad.length - 1] ^= 0xff;
      return bad;
    }
    return rec.bytes;
  }

  /// Verify committed map digest via Blood world.wasm and sign OpenChannel payload as Hub.
  signOpenChannel(chainId, openTx) {
    if (this.faultMode === "offline") {
      throw new Error("Hub is offline");
    }
    const world = this.cluster.nodes[0].headWorld();
    const blobMeta = world.blobs.find((b) => b.blobId === openTx.mapBlobId);
    if (!blobMeta) throw new Error(`Map blob ${openTx.mapBlobId} not committed on chain`);
    const mapBytes = this.getBlobBytes(openTx.mapBlobId);
    if (!mapBytes) throw new Error(`Map blob ${openTx.mapBlobId} bytes unavailable on hub`);
    // Blood verifies SHA-256 digest, length, and WCM1 map format!
    this.wasm.verifyBlob(BLOB_KIND.MAP, blobMeta.byteLen, blobMeta.digest, mapBytes);
    const payload = this.wasm.signingPayloadTx(chainId, openTx);
    return this.wasm.ed25519Sign(this.hubSeed, payload);
  }

  startSession({ channelId, seat0, seat1, mapBlobId, tickMs = 0 }) {
    const mapBytes = this.getBlobBytes(mapBlobId);
    if (!mapBytes) throw new Error("missing map bytes for session");
    const init = this.wasm.channelInit(channelId, seat0, seat1, this.hubPubkey, mapBytes);
    const idHex = toHex(channelId);
    const session = {
      channelId,
      channelIdHex: idHex,
      seat0,
      seat1,
      mapBlobId: BigInt(mapBlobId),
      mapBytes,
      matchBytes: init.matchBytes,
      channelRoot: init.channelRoot,
      ticks: [],
      pendingInputs: { 0: null, 1: null },
      settledSubmitted: false,
      frozen: false,
    };
    this.sessions.set(idHex, session);
    if (tickMs > 0) {
      const timer = setInterval(() => {
        try {
          const s = this.sessions.get(idHex);
          if (!s || this.faultMode === "offline") return;
          const st = decodeMatchState(s.matchBytes);
          if (st.finished) {
            clearInterval(timer);
            this.timers.delete(idHex);
            return;
          }
          this.advanceTick(idHex);
        } catch {
          // ignore transient errors in timer
        }
      }, tickMs);
      this.timers.set(idHex, timer);
    }
    this._broadcast({
      type: "channel_started",
      channelId: idHex,
      seat0: toHex(seat0),
      seat1: toHex(seat1),
      mapBlobId: String(mapBlobId),
      state: serializeMatchState(decodeMatchState(session.matchBytes), session.channelRoot),
    });
    return session;
  }

  /// Accept a player's signed input anchored to current prev_tick_hash, verified strictly by Blood world.wasm!
  submitPlayerInput({ channelIdHex, seat, tick, prevTickHashHex, action, sigHex }) {
    const s = this.sessions.get(channelIdHex);
    if (!s) throw new Error("unknown channel session");
    const st = decodeMatchState(s.matchBytes);
    if (st.finished) throw new Error("match already finished");
    const expectedTick = st.tick + 1;
    if (tick !== expectedTick) {
      throw new Error(`stale input tick=${tick}, expected=${expectedTick}`);
    }
    const prevHash = fromHex(prevTickHashHex);
    if (!bytesEq(prevHash, st.prevTickHash)) {
      throw new Error("prev_tick_hash mismatch");
    }
    const pubkey = seat === 0 ? s.seat0 : s.seat1;
    const sig = fromHex(sigHex);
    const chainId = this.cluster.chainId();
    const payload = this.wasm.signingPayloadPlayerInput(
      chainId, s.channelId, tick, st.prevTickHash, seat, action
    );
    if (!this.wasm.ed25519Verify(pubkey, payload, sig)) {
      throw new Error("invalid player input signature");
    }
    s.pendingInputs[seat] = { action, hasSig: true, sig };
    return true;
  }

  /// Produce the next signed HubTick via Blood world.wasm, verify it, and broadcast to players.
  advanceTick(channelIdHex) {
    if (this.faultMode === "offline") return null;
    const s = this.sessions.get(channelIdHex);
    if (!s) throw new Error("unknown session");
    const st = decodeMatchState(s.matchBytes);
    if (st.finished) return null;

    const tick = st.tick + 1;
    const prevTickHash = st.prevTickHash;
    const in0 = s.pendingInputs[0] ?? { action: ACT.STAY, hasSig: false, sig: ZERO64 };
    const in1 = s.pendingInputs[1] ?? { action: ACT.STAY, hasSig: false, sig: ZERO64 };
    s.pendingInputs[0] = null;
    s.pendingInputs[1] = null;

    const chainId = this.cluster.chainId();
    const stepped = this.wasm.channelStep(s.matchBytes, in0.action, in1.action);

    // Optional fault injection for testing bad-transition & equivocation fault proofs!
    if (this.faultMode === "bad-root") {
      const bogusRoot = stepped.channelRoot.slice();
      bogusRoot[0] ^= 0xff;
      const badMsg = this.wasm.signingPayloadHubTick(
        chainId, s.channelId, tick, prevTickHash, in0.action, in1.action, bogusRoot
      );
      const badSig = this.wasm.ed25519Sign(this.hubSeed, badMsg);
      const badTick = {
        tick, prevTickHash,
        p0Action: in0.action, p0HasSig: in0.hasSig, p0Sig: in0.sig,
        p1Action: in1.action, p1HasSig: in1.hasSig, p1Sig: in1.sig,
        claimedChannelRoot: bogusRoot, hubSig: badSig,
      };
      this._broadcast({
        type: "hub_tick",
        channelId: channelIdHex,
        tick: serializeSignedTick(badTick),
        faultInjected: "bad-root",
      });
      return { signedTick: badTick, faultInjected: "bad-root" };
    }

    const hubMsg = this.wasm.signingPayloadHubTick(
      chainId, s.channelId, tick, prevTickHash, in0.action, in1.action, stepped.channelRoot
    );
    const hubSig = this.wasm.ed25519Sign(this.hubSeed, hubMsg);
    const signedTick = {
      tick,
      prevTickHash,
      p0Action: in0.action,
      p0HasSig: in0.hasSig,
      p0Sig: in0.sig,
      p1Action: in1.action,
      p1HasSig: in1.hasSig,
      p1Sig: in1.sig,
      claimedChannelRoot: stepped.channelRoot,
      hubSig,
    };

    // Optional equivocation fault injection: also sign a conflicting tick for the same tick number!
    let conflictingTick = null;
    if (this.faultMode === "equivocate") {
      const altRoot = stepped.channelRoot.slice();
      altRoot[31] ^= 0xaa;
      const altMsg = this.wasm.signingPayloadHubTick(
        chainId, s.channelId, tick, prevTickHash, in0.action, in1.action, altRoot
      );
      const altSig = this.wasm.ed25519Sign(this.hubSeed, altMsg);
      conflictingTick = {
        tick, prevTickHash,
        p0Action: in0.action, p0HasSig: in0.hasSig, p0Sig: in0.sig,
        p1Action: in1.action, p1HasSig: in1.hasSig, p1Sig: in1.sig,
        claimedChannelRoot: altRoot, hubSig: altSig,
      };
    }

    // Verify through Blood channelVerifyTick before updating hub state!
    const verified = this.wasm.channelVerifyTick(chainId, s.matchBytes, signedTick);
    s.matchBytes = verified.matchBytes;
    s.channelRoot = verified.channelRoot;
    s.ticks.push(signedTick);

    const nextSt = decodeMatchState(s.matchBytes);
    this._broadcast({
      type: "hub_tick",
      channelId: channelIdHex,
      tick: serializeSignedTick(signedTick),
      state: serializeMatchState(nextSt, s.channelRoot),
    });
    if (conflictingTick) {
      this._broadcast({
        type: "hub_tick",
        channelId: channelIdHex,
        tick: serializeSignedTick(conflictingTick),
        faultInjected: "equivocate",
      });
    }

    // Automatically submit L1 settlement on match completion when hub is honest & online.
    if (nextSt.finished && !s.settledSubmitted && this.faultMode === "normal") {
      this.tryAutoSettle(channelIdHex);
    }

    return { signedTick, conflictingTick, state: nextSt, channelRoot: s.channelRoot };
  }

  tryAutoSettle(channelIdHex) {
    const s = this.sessions.get(channelIdHex);
    if (!s || s.settledSubmitted || this.faultMode === "offline") return false;
    const world = this.cluster.nodes[0].headWorld();
    const hubRec = world.hubs.find((h) => bytesEq(h.pubkey, this.hubPubkey));
    if (!hubRec) return false;
    const tx = {
      type: TX.SUBMIT_SETTLEMENT,
      submitter: this.hubPubkey,
      nonce: hubRec.nonce,
      channelId: s.channelId,
      mapBytes: s.mapBytes,
      tickLogBytes: encodeTickLog(s.ticks),
      sig: ZERO64,
    };
    const payload = this.wasm.signingPayloadTx(this.cluster.chainId(), tx);
    tx.sig = this.wasm.ed25519Sign(this.hubSeed, payload);
    this.cluster.submitTx(tx);
    s.settledSubmitted = true;
    this._broadcast({ type: "settlement_submitted", channelId: channelIdHex, by: "hub" });
    return true;
  }

  stopAllTimers() {
    for (const t of this.timers.values()) clearInterval(t);
    this.timers.clear();
  }

  _broadcast(msg) {
    if (this.wsServer) this.wsServer.broadcast(msg);
  }
}

export function serializeSignedTick(t) {
  return {
    tick: t.tick,
    prevTickHash: toHex(t.prevTickHash),
    p0Action: t.p0Action,
    p0HasSig: t.p0HasSig,
    p0Sig: toHex(t.p0Sig),
    p1Action: t.p1Action,
    p1HasSig: t.p1HasSig,
    p1Sig: toHex(t.p1Sig),
    claimedChannelRoot: toHex(t.claimedChannelRoot),
    hubSig: toHex(t.hubSig),
  };
}

export function serializeMatchState(st, channelRoot) {
  return {
    channelId: toHex(st.channelId),
    width: st.width,
    height: st.height,
    maxTicks: st.maxTicks,
    tick: st.tick,
    p0X: st.p0X,
    p0Y: st.p0Y,
    p0Score: st.p0Score,
    p1X: st.p1X,
    p1Y: st.p1Y,
    p1Score: st.p1Score,
    gemsRemaining: st.gemsRemaining,
    finished: st.finished,
    winner: st.winner,
    prevTickHash: toHex(st.prevTickHash),
    channelRoot: toHex(channelRoot),
    tiles: Array.from(st.tiles),
  };
}
