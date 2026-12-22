# Worldchain: ECS-Native Chain & State-Channel Game Engine

## 1. Architecture & Consensus-Native State Placement

Worldchain (`evmts/worldchain`) is an independent L1 chain in Zig 0.15.2 (`~/.zvm/0.15.2/zig`) modeled as a deterministic, Bevy-inspired ECS engine. Following Guillotine's comptime style, schemas—component layouts, placement tiers, and schedules—compile into zero-allocation tables and canonical binary codecs. Following MUD, tables are separated from systems, systems declare explicit table write masks, and mutations emit mirrored typed events.

Engine state categories are stored and Blake3-committed separately in every block header (`entity_root`, `component_root`, `resource_root`, `system_root`, `blob_root`, `channel_root`, `event_root`):
- **Entities:** Monotonic IDs, owners, component bitmasks, and optional `ChannelLock`.
- **Components:** Per-type sorted sparse-set tables tagged with a placement tier.
- **Resources:** Global singletons (block tick, lobby config, hub bonds/reputation).
- **Systems:** Registered WASM module hashes, schedule stages, and write masks.
- **Events:** Per-block/per-tick mirrored log hashed into `event_root` (excluded from live state).

Consensus directly enforces four placement tiers:
1. **`OnChain` (Replicated Bytes):** Full canonical bytes replicated by all validators (lobby state, accounts, hub bonds, channel escrows, system registry).
2. **`HashedBlob` (Hash-Committed External Bytes):** Only `(blake3_hash, byte_len, kind)` lives on-chain (WASM modules, maps, transcripts). Hubs deliver raw bytes off-chain; nodes and browsers verify hashes before execution.
3. **`ChannelLocal` (Off-Chain Simulation):** High-frequency match ECS state isolated inside fixed-ID channels (`Blake3(chain_id‖nonce‖participants‖module_hash)`), driven by ordered Ed25519-signed move logs and settled to L1 via cooperative signatures or dispute replay.
4. **`LocalOnly` (Presentation):** Camera, interpolation, sprites, UI, and Tevm-MUD optimistic overlay scratchpads—excluded at compile time from consensus roots.

Unlike Bevy's parallel default scheduler, Worldchain enforces an explicit deterministic topological schedule (`Ingress→Rules→Reactions→Settlement`), integer/Q16.16 fixed-point math, and block/channel-seeded PRNG. This cleanly separates agreement (replicated L1 sub-roots), availability (L1 bytes, participant-acknowledged blobs, player/hub move logs), and performance (high-frequency ticks off-chain).

## 2. Shared WASM Execution, Consensus & Local-First Hubs

**One Core, Three Targets:** A single Zig core compiles to (a) native validator/hub binaries, (b) `wasm32-freestanding` modules for browsers/Node, and (c) an embedded, zero-dependency deterministic WASM32 integer-MVP interpreter inside the chain node. Static validation rejects floats and ambient host clocks; execution enforces fuel caps, bounded linear memory, and a minimal ECS host ABI (`step_tick`, `apply_event`, `table_get`, `table_set`, `emit_event`). Running identical `.wasm` binaries in browser and on-chain prevents rule divergence.

**Simple BFT-Lite Consensus:** Zero Ethereum or rollup dependencies. A static validator set runs deterministic round-robin proposals with two-phase `Prevote`/`Precommit` using `std.crypto.sign.Ed25519` and `Blake3`. Collecting `>2/3` signatures gives instant finality, eliminating reorg complexity around channel locks.

**Local-First Operator Hubs:** Hubs run lightweight WebSocket/HTTP relays that sequence channel moves at low latency, serve verified blobs, mirror events, co-sign checkpoints, and submit settlements. The protocol explicitly assumes hubs have reputational and economic incentives to stay honest: hubs lock on-chain bonds and accumulate public on-chain reputation (settled matches vs. slashed faults). Clients execute WASM rules locally and overlay predicted writes until reconciled against hub/chain confirmations (Tevm-MUD pattern).

## 3. First Runnable Slice: Global Lobby & "Arena"

- **Global Lobby (On-Chain):** Shared persistent grid where players register avatars, move/emote via L1 txs, inspect hub bonds/reputation, and open matches, attaching `ChannelLock(channel_id)` to participating lobby entities/stakes.
- **Arena Match (Channel & Browser WASM):** 2-player tick-based capture/skirmish arena loaded from `HashedBlob` (`arena.wasm` and tilemap). Players run `arena.wasm` locally in browser with optimistic overlay, synced through a local-first hub via ordered signed moves. Final player+hub signatures settle deltas (`winner`, `trophy_delta`, `unlock`) atomically back to the L1 lobby.

## 4. Tradeoffs & Hard Failure Cases

**Tradeoffs:**
- *Embedded WASM interpreter vs. native/JIT:* Slower than native, but L1 only executes WASM for module checks, lightweight lobby rules, or rare channel disputes; guarantees bit-exact determinism with zero third-party deps.
- *BFT-lite finality vs. Nakamoto:* Instant channel lock/unlock finality, trading off liveness if `>=1/3` validators stall.
- *Bonded hubs vs. decentralized DA:* Sub-50ms gameplay and small chain footprint, relying on economic honesty for fast-path liveness while retaining cryptographic L1 safety.

**Hard Failure Cases & Defenses:**
1. *Hub vanishes mid-match:* Any player posts the latest mutually signed checkpoint preimage (verified against its signed `checkpoint_root`) plus trailing signed moves to L1, starting a `challenge_window`. L1 replays ticks in the metered WASM VM and settles deterministically.
2. *Hub equivocation:* Two hub-signed envelopes for identical `(channel_id, seq)` with differing payloads form a compact L1 fraud proof slashing the hub's bond and recording a fault.
3. *Unavailable `HashedBlob`:* Opening a channel requires participant signatures acknowledging receipt of every required blob hash before locking entities, preventing trapped state.
4. *WASM DoS / non-determinism:* Fuel limits, memory bounds, and static rejection of float/ambient ops bound on-chain dispute cost.
5. *Locked-entity race:* Consensus rejects any L1 write targeting an entity with an active `ChannelLock` until settlement or timeout expiry.

## 5. Implementation & Test Plan

Single reproducible `build.zig` (Zig 0.15.2) plus zero-dependency Node static/WS harness (`web/`). No paid services or real funds.

1. **M1 (ECS Core & Placement):** Comptime schema registry, sorted sparse-set tables, 4 placement tiers, separate Blake3 state roots, deterministic scheduler, optimistic overlay/rollback store.
2. **M2 (Chain, Consensus & WASM VM):** Canonical tx/block codec, Ed25519 BFT-lite validator loop, chain import/replay, metered WASM32 integer interpreter, ECS host ABI.
3. **M3 (Channels & Hub):** Fixed-ID channel state machine (open, lock, checkpoint, cooperative settle, WASM dispute replay, equivocation slash) and local hub WS/blob server.
4. **M4 (Arena & Browser Client):** Compile shared engine and Arena rules to `arena.wasm`; minimal HTML5 Canvas client for lobby play, channel breakout, local prediction/reconciliation, and hub sync.

**Independent Verification (Guillotine / ZEVM Rigor):**
- *Differential Tests:* Execute identical seeds/move logs across (1) native Zig ECS, (2) on-chain Zig WASM interpreter, and (3) Node/browser `WebAssembly`; assert bit-identical per-tick state roots and events.
- *Consensus & Chain-Import Tests:* Multi-validator cluster covering leader rotation, finality certs, equivocating validator rejection, invalid state-root rejection, and full genesis replay.
- *Adversarial Channel Tests:* Cooperative settle, hub-drop L1 WASM dispute, hub equivocation slash, corrupted blob rejection, and `ChannelLock` double-spend rejection.
- *Fuzzing:* Deterministic fuzzers over WASM VM fuel/bounds, ECS binary codecs, and out-of-order channel envelopes.

## 6. Guarantees, Honest Limitations & Future Extensions

**Explicit Guarantees:** Bit-exact ECS determinism across native, on-chain WASM, and browser; Blake3 integrity for external blobs; instant finality under `<1/3` faulty validators; unilateral L1 escape from vanished/cheating hubs; compile-time isolation of presentation state.

**Honest Limitations (v1):** Static validator set; integer-only WASM MVP subset; single-hub relay per channel (no P2P NAT traversal); append-log/in-memory state store (no pruning); no hidden-information privacy.

**Future Extensions:** Dynamic PoS validators, multi-hub failover, Merkle light-client browser proofs, commit-reveal or ZK fog-of-war channels, and governed WASM system upgrades.

