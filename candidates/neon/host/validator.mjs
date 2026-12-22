// Streamlet Validator / Follower node driven strictly by Blood world.wasm + fsync Journal.

import {
  CONS_ACT, Writer, bytesEq, toHex,
  encodeGenesisConfig, decodeConsensusState, decodeBlock, encodeBlock, decodeWorld,
} from "../web/codec.mjs";
import {
  encodeEventAdvanceEpoch, encodeEventOnProposal, encodeEventOnVote,
} from "../web/wasm_client.mjs";
import { DurableJournal, FRAME_KIND } from "./journal.mjs";

export class ValidatorNode {
  constructor({ wasm, genesisCfg, myIdx, seed = null, journalPath = null }) {
    this.wasm = wasm;
    this.genesisCfg = genesisCfg;
    this.myIdx = myIdx; // 0..N-1 or 255 for pure follower
    this.seed = seed;
    this.journal = journalPath ? new DurableJournal(journalPath) : null;
    this.mempool = [];
    this.consensusBytes = wasm.consensusInit(genesisCfg, myIdx);
    this.knownBlocks = new Map(); // blockHashHex -> blockBytes
    this.knownVotes = new Map(); // `${epoch}:${voterIdx}:${blockHashHex}` -> vote

    if (this.journal) {
      const rec = this.journal.readAndRecover();
      if (rec.frames.length === 0) {
        const gw = encodeGenesisConfig(genesisCfg);
        gw.u8(myIdx);
        this.journal.append(FRAME_KIND.GENESIS, gw.finish());
      } else {
        this._replayFrames(rec.frames);
      }
    }
  }

  _replayFrames(frames) {
    let sawGenesis = false;
    for (const f of frames) {
      if (f.kind === FRAME_KIND.GENESIS) {
        if (sawGenesis) throw new Error("duplicate genesis frame in journal");
        // Verify genesis frame matches configured genesisCfg + myIdx!
        const gw = encodeGenesisConfig(this.genesisCfg);
        gw.u8(this.myIdx);
        if (!bytesEq(f.payload, gw.finish())) {
          throw new Error("journal genesis config mismatch");
        }
        this.consensusBytes = this.wasm.consensusInit(this.genesisCfg, this.myIdx);
        sawGenesis = true;
      } else if (f.kind === FRAME_KIND.CONSENSUS_EVENT) {
        if (!sawGenesis) throw new Error("consensus event before genesis frame");
        const { consensusBytes } = this.wasm.consensusStep(this.consensusBytes, f.payload);
        this.consensusBytes = consensusBytes;
      } else {
        throw new Error(`unknown journal frame kind ${f.kind}`);
      }
    }
  }

  state() {
    return decodeConsensusState(this.consensusBytes);
  }

  headWorldBytes() {
    const st = this.state();
    const blk = st.blocks.find((b) => bytesEq(b.blockHash, st.headNotarizedHash));
    if (!blk || blk.worldBytes.length === 0) throw new Error("missing head world bytes");
    return blk.worldBytes;
  }

  finalizedWorldBytes() {
    const st = this.state();
    const blk = st.blocks.find((b) => bytesEq(b.blockHash, st.finalizedHash));
    if (!blk || blk.worldBytes.length === 0) throw new Error("missing finalized world bytes");
    return blk.worldBytes;
  }

  headRoots() {
    return this.wasm.worldRoots(this.headWorldBytes());
  }

  headWorld() {
    return decodeWorld(this.headWorldBytes());
  }

  /// Validate tx against current head world state via Blood world.wasm and queue in mempool.
  submitTx(tx) {
    // Check validity against head state + already-queued txs!
    let simWorld = this.headWorldBytes();
    for (const q of this.mempool) {
      try {
        simWorld = this.wasm.validateTx(simWorld, q);
      } catch {
        // skip stale queued tx
      }
    }
    this.wasm.validateTx(simWorld, tx); // throws WcProtocolError if invalid!
    this.mempool.push(tx);
    return true;
  }

  /// Execute one ConsensusEvent in Blood, persist-before-send to journal, and return outbound messages + actions.
  applyEvent(eventBytes, { persist = true } = {}) {
    const { consensusBytes, actions } = this.wasm.consensusStep(this.consensusBytes, eventBytes);
    // Persist-before-send: fsync journal BEFORE updating observable state or returning outbound votes!
    if (persist && this.journal) {
      this.journal.append(FRAME_KIND.CONSENSUS_EVENT, eventBytes);
    }
    this.consensusBytes = consensusBytes;
    const outboundVotes = [];
    for (const a of actions) {
      if (a.kind === CONS_ACT.WANT_VOTE && this.seed) {
        const sig = this.wasm.ed25519Sign(this.seed, a.signPayload);
        const vote = {
          chainId: this.state().chainId,
          epoch: a.epoch,
          blockHash: a.blockHash,
          voterIdx: a.voterIdx,
          sig,
        };
        outboundVotes.push(vote);
      }
    }
    return { actions, outboundVotes };
  }

  advanceEpoch(newEpoch) {
    return this.applyEvent(encodeEventAdvanceEpoch(newEpoch));
  }

  onProposal(blockBytes) {
    const bhash = this.wasm.blockHash(blockBytes);
    const res = this.applyEvent(encodeEventOnProposal(blockBytes));
    this.knownBlocks.set(toHex(bhash), blockBytes);
    return { ...res, blockHash: bhash };
  }

  onVote(vote) {
    const res = this.applyEvent(encodeEventOnVote(vote));
    this.knownVotes.set(`${vote.epoch}:${vote.voterIdx}:${toHex(vote.blockHash)}`, vote);
    return res;
  }

  /// If this node is the deterministic leader for `epoch`, build & sign a proposal using valid mempool txs.
  tryBuildProposal(epoch) {
    const st = this.state();
    const leader = this.wasm.leaderForEpoch(st.chainId, st.validators.length, epoch);
    if (this.myIdx !== leader || !this.seed || st.halted) return null;

    // Filter mempool against head world state so invalid/stale txs never poison a block.
    let simWorld = this.headWorldBytes();
    const validTxs = [];
    const remaining = [];
    for (const tx of this.mempool) {
      try {
        simWorld = this.wasm.validateTx(simWorld, tx);
        validTxs.push(tx);
      } catch {
        // drop stale/invalid tx from mempool
      }
    }
    this.mempool = remaining;

    const { blockBytes, signPayload } = this.wasm.consensusPrepareProposal(
      this.consensusBytes,
      epoch,
      validTxs,
    );
    const blk = decodeBlock(blockBytes);
    blk.proposerSig = this.wasm.ed25519Sign(this.seed, signPayload);
    const signedBytes = encodeBlock(blk).finish();
    return signedBytes;
  }
}

/// In-process N-validator Streamlet cluster (N=4 by default, or N=1 dev) with real fsync journals & Blood WASM.
export class ValidatorCluster {
  constructor({ wasm, genesisCfg, seeds, dataDir = null }) {
    this.wasm = wasm;
    this.genesisCfg = genesisCfg;
    this.seeds = seeds;
    this.nodes = seeds.map((seed, idx) => new ValidatorNode({
      wasm,
      genesisCfg,
      myIdx: idx,
      seed,
      journalPath: dataDir ? `${dataDir}/val-${idx}.wcj` : null,
    }));
    this.follower = new ValidatorNode({
      wasm,
      genesisCfg,
      myIdx: 255,
      seed: null,
      journalPath: dataDir ? `${dataDir}/follower.wcj` : null,
    });
    this.epoch = 0n;
    this.onBlockNotarized = null;
    this.onBlockFinalized = null;
  }

  chainId() {
    return this.nodes[0].state().chainId;
  }

  submitTx(tx) {
    // Validate on primary (accounting for queued mempool txs) & mirror into every validator mempool.
    this.nodes[0].submitTx(tx);
    for (let i = 1; i < this.nodes.length; i++) {
      try {
        this.nodes[i].submitTx(tx);
      } catch {
        // ignore if a lagging node rejects before catching up
      }
    }
    return true;
  }

  /// Drive one full synchronous Streamlet epoch across all validators + validating follower.
  stepEpoch() {
    this.epoch += 1n;
    const ep = this.epoch;
    const st0 = this.nodes[0].state();
    const leaderIdx = this.wasm.leaderForEpoch(st0.chainId, st0.validators.length, ep);
    const leader = this.nodes[leaderIdx];

    const proposalBytes = leader.tryBuildProposal(ep);
    if (!proposalBytes) return null;

    const allVotes = [];
    for (const n of this.nodes) {
      const { outboundVotes } = n.onProposal(proposalBytes);
      allVotes.push(...outboundVotes);
    }
    this.follower.onProposal(proposalBytes);

    let finalizedInfo = null;
    let notarizedInfo = null;
    for (const n of this.nodes) {
      for (const v of allVotes) {
        const { actions } = n.onVote(v);
        for (const a of actions) {
          if (a.kind === CONS_ACT.NOTARIZED && !notarizedInfo) notarizedInfo = a;
          if (a.kind === CONS_ACT.FINALIZED) finalizedInfo = a;
        }
      }
    }
    for (const v of allVotes) {
      this.follower.onVote(v);
    }
    // Clear included txs from non-leader mempools after block is notarized.
    for (const n of this.nodes) {
      if (n.mempool.length > 0) {
        const headW = n.headWorldBytes();
        n.mempool = n.mempool.filter((tx) => {
          try {
            n.wasm.validateTx(headW, tx);
            return true;
          } catch {
            return false;
          }
        });
      }
    }
    if (notarizedInfo && this.onBlockNotarized) this.onBlockNotarized(notarizedInfo);
    if (finalizedInfo && this.onBlockFinalized) this.onBlockFinalized(finalizedInfo);
    return { epoch: ep, leaderIdx, proposalBytes, votes: allVotes, notarizedInfo, finalizedInfo };
  }
}
