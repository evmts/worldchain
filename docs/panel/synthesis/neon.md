# Worldchain: Synthesized Architecture & Plan

## 1. Input Critique & Concrete Choices

- **`astra`**
  - *Strength:* Disciplined execution boundary—genesis manifest passed as data (avoiding self-referential builds), strict bounded codecs, import-free freestanding WASM, graceful sprite fallback, and `fsync`-framed crash recovery.
  - *Limitation:* Single block signer offers no Byzantine safety, executes only one fixed WASM without fuel metering, and lacks hub slashing or tick progression (allowing turn stalls).
  - *Choice:* Keep genesis-as-data, bounded codecs, import-free `rules.wasm`, cosmetic fallback, and framed recovery; replace single-signer authority with Streamlet and add metered replay plus bonded hubs.

- **`opus`**
  - *Strength:* Four-validator Streamlet as a pure `step(state, event) -> actions` state machine; the core rule that block validity reads only `shared` state and block-embedded bytes; fixed-index tables avoiding history-dependent archetype order; dual browser execution (V8 predicts, metered `core.wasm` validates before signing); and an independent `node:crypto` verifier.
  - *Limitation:* Relies on an unmeasured 100M fuel/s interpreter target for 256-tick replays and omits entity-level channel locks and mirrored ECS event roots.
  - *Choice:* Adopt Streamlet, the core availability rule, fixed-index tables, SHA-256 + Ed25519 (matching `node:crypto`), dual V8/`core.wasm` execution, and hub-ticked Gem Rush—capped at 128 ticks to guarantee replay headroom.

- **`neon`**
  - *Strength:* Per-category ECS roots plus mirrored `event_root`, `ChannelLock` entity mutexes, compile-time write masks, deterministic topological schedules (`Ingress -> Rules -> Reactions -> Settlement`), and Tevm-MUD optimistic overlays.
  - *Limitation:* Tendermint-style Prevote/Precommit adds locking/view-change risk, host-callback WASM imports complicate the interpreter, and unmetered browser signing risks V8-vs-chain fuel divergence.
  - *Choice:* Adopt `ChannelLock`, mirrored `event_root`, write masks, topological schedules, and optimistic overlays; drop host imports for pure bounded-buffer `rules.wasm`, and defer periodic checkpoints.

## 2. Consensus-Critical Types & State Placement

A Zig `comptime` registry assigns each component a placement tier, byte cap, codec, and system write mask, enforced at compile time, tx decoding, and root commitment:

- **`shared`:** Full canonical bytes on-chain (lobby accounts, scores, hub bonds/reputation, `ChannelLock`, channel headers).
- **`committed`:** `(digest, len, kind, publisher)` on-chain; raw bytes (`rules.wasm`, maps, sprites) delivered off-chain and SHA-256 verified. Keeping `rules.wasm` `committed` avoids bloating L1 during cooperative settlement.
- **`channel`:** Off-chain match ECS state; only headers and settled summaries hit L1.
- **`local`:** Camera, sprites, and Tevm-MUD optimistic overlays; excluded at compile time.

**Core Rule:** Block validity reads only `shared` state and bytes embedded inside the block; missing external blobs never halt or fork consensus.

Canonical little-endian types (domain-separated SHA-256 + Ed25519):
- `GenesisManifest { version, chain_id, validators[4], placement_hash, schedule_hash, initial_root }`
- `Entity { id: u32, gen: u32, owner: PubKey, comp_mask: u64, lock: ?ChannelId }`
- `BlobRef { digest: [32]u8, len: u32, kind: enum { rules, map, sprite }, publisher: PubKey }`
- `Channel { id: [32]u8, rules: [32]u8, map: [32]u8, hub: PubKey, seats: [2]PubKey, stake: u64, open_h: u64, deadline_h: ?u64, best_tick: u32, best_hash: [32]u8, status: enum { open, challenging, settled, slashed } }`
- `StateRoots { entity, component, resource, system, placement, blob, channel }` (whole-table SHA-256 in type and entity-index order)
- `BlockHeader { chain_id, height, epoch, parent, proposer, tx_root, state_root, event_root, notary_sigs }`
- `Tx`: `Register | PostBlobRef | LobbyMove | BondHub | OpenChannel | CoopSettle | DisputeSettle | FraudProof`
- `PlayerInput`: `Sign(chain_id, channel_id, seq, ack_tick, ack_hash, action)`
- `HubTick`: `Sign(chain_id, channel_id, tick, prev_hash, inputs[2], state_hash)`

## 3. Execution, Happy Path & Hub Failures

Consensus runs four-validator Streamlet (`f = 1`, quorum `3/4`, 1 s epochs; three consecutive notarized epochs finalize the middle block). Game 1 is **Gem Rush**: 2 players, 16x16 map, max 128 ticks, import-free integer-only `rules.wasm` (<=64 KiB, 50k fuel/tick, 10M block fuel cap).

- **Happy Path:** Players register in the `shared` lobby and download `rules.wasm`, map, and sprites from a bonded hub, verifying SHA-256 locally. Seats and hub sign `OpenChannel` only after holding verified gameplay blobs. L1 sets `ChannelLock` on both seats (rejecting conflicting L1 writes) and encumbers hub bond (`bond >= open_stakes`). Browsers execute `rules.wasm` in V8 for zero-latency optimistic rendering while `core.wasm` (embedding the metered Zig interpreter) validates every hub tick before signing or saving to IndexedDB. The hub sequences inputs at ~10 ticks/s (missing input = deterministic no-op, preventing stalls). At completion, all three sign `CoopSettle`; L1 checks 3 signatures, projects scores/reputation, and clears `ChannelLock`.
- **Hub Disappears:** Either player posts `DisputeSettle` embedding `rules.wasm`, `map`, and their persisted `HubTick` log to any validator. L1 verifies blob hashes, replays ticks in the metered interpreter, and starts a 10-block challenge window (block-counted so chain halts never expire channels). Anyone may post a longer valid log; after expiry, the highest valid tick settles (unfinished matches refund stakes and unlock seats).
- **Hub Equivocates or Lies:** Two conflicting hub-signed `HubTick`s at the same `(channel_id, tick)`, or a hub-signed prefix (with embedded `rules.wasm` + `map`) whose metered L1 replay disagrees with `state_hash` or traps, form a `FraudProof`. L1 slashes the hub's bond, logs a fault, refunds active stakes, and unlocks seats. Input withholding remains unprovable; hub reputation and switching deter it.

## 4. Data Recovery & Deterministic Checks

- **Crash & Blob Recovery:** Validators and hubs `fsync` length-framed blocks, votes, and receipts before network emission. Restart replays from genesis, discarding only a torn trailing frame and halting on corruption or competing notarized headers. Missing or corrupt sprites render a built-in fallback tile; missing gameplay blobs stop players from signing `OpenChannel`, ensuring honest seats retain settlement preimages.
- **Deterministic Checks:** Decoders reject unknown tags, unsorted entries, duplicates, trailing bytes, overflow, and oversized frames before allocation. Fixed-index iteration guarantees snapshot-vs-replay identity. `rules.wasm` forbids floats, clocks, and host imports, running in fresh per-tick instances under identical fuel caps. A standalone Node verifier (`node:crypto`, zero Zig) independently verifies headers, codecs, and all sub-roots directly from the spec.

## 5. Implementation & Validation Plan

**Next Round (v1 — Zig 0.15.2, local Node, browser):**
1. *ECS & Placement:* Comptime registry, write masks, fixed-index tables, SHA-256 sub-roots, `event_root`, `ChannelLock`, compile-fail placement tests, and the independent `node:crypto` verifier.
2. *Metered WASM & Gem Rush:* Integer-MVP Zig interpreter, `rules.wasm`, and `core.wasm`; differential tests (native Zig vs. interpreter vs. V8 on random modules and full games) plus codec/VM fuzzing.
3. *Streamlet & Durability:* Pure `step` engine, 4-process loopback cluster, crash-at-each-write-point recovery tests, and seeded fault simulator proving safety under 1 equivocator plus a 2-equivocator negative control that must conflict.
4. *Channels, Hub & Browser E2E:* Local Zig hub, Canvas client (lobby, V8 overlay, `core.wasm` validation, IndexedDB catch-up, sprite fallback), adversarial tests (`CoopSettle`, hub-kill `DisputeSettle`, `FraudProof` slashing, locked-entity rejection), and clean two-directory reproducible build hash check.

**Longer-Term Scope:** Co-signed periodic checkpoints (>128-tick matches), multi-block dispute replay, on-chain WASM lobby systems, Merkle row proofs for light clients, dynamic validator rotation, multi-hub failover, anti-Sybil/VRF randomness, and commit-reveal/ZK hidden-information games.

