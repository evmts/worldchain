# Worldchain · Neon (Anomaly Blood 0.0.19)

An independent, from-scratch game-engine blockchain written in **Anomaly Blood 0.0.19** (`caps: []`, `test_caps: []`, zero external dependencies, no Zig, no Ethereum/rollup dependency).

All ECS state, binary codecs, placement enforcement, SHA-256 / Ed25519 verification, Gem Rush channel game rules, L1 state transitions, and 4-validator Streamlet consensus compile into a single freestanding, import-free WebAssembly module (`world.wasm`, 0 host imports). The exact same `world.wasm` bytes execute in validators, validating followers, local-first operator hubs, and browsers.

> **Security notice:** Anomaly Blood `std.crypto` is pre-alpha and unaudited. Do not use with real funds or production assets.

---

## Architecture

### 1. First-Class State Placement (`ecs.blood`)

State placement is enforced directly inside consensus via a static component registry and deterministic schedule (`SYS_INGRESS -> SYS_RULES -> SYS_REACTIONS -> SYS_SETTLEMENT`, plus channel-isolated `SYS_CHANNEL_SIM`). Every mutation passes through `world.ecs.check_write(comp_id, scope, system_mask, payload_len)`:

| Placement | On-Chain Commitment | Examples | Consensus Rule |
| --- | --- | --- | --- |
| `Shared` | Full canonical little-endian bytes | Global lobby players, coordinates, nonces, credits, scores, `ChannelLock`, hub bonds/reputation, `ChannelRecord` | Writable only by permitted L1 schedule stages; size-capped |
| `Committed` | Metadata only `(blob_id, kind, byte_len, sha256, publisher)` | Arena maps (`WCM1`), player avatar sprites (`WCS1`) | **Block validity never requires external downloads.** External bytes are verified by Blood `verify_external_blob` before use; missing/corrupt sprites fall back to a built-in avatar |
| `Channel` | `ChannelLock` on open; outcome + `log_digest` on settle | Gem Rush match entities, tiles, scores, tick hash chain | Separate `channel_root`; cannot write `Shared` components |
| `Local` | Nothing (`max_bytes: 0`, `writer_mask: 0`) | Camera, Canvas UI, Tevm-MUD optimistic prediction overlay | Rejected (`ERR_PLACEMENT_VIOLATION`) if written to consensus or channel scope |

Every block computes **8 independent domain-separated SHA-256 roots** (`entities_root`, `components_root`, `resources_root`, `systems_root`, `placement_root`, `blobs_root`, `channels_root`, `event_root`) combined into `state_root`, plus a strict **credit conservation invariant** checked in `SYS_SETTLEMENT`.

### 2. Gem Rush Channels & Local-First Hubs (`game.blood`, `chain.blood`, `host/hub.mjs`)

- **Game:** 2-player pure-integer Gem Rush (`12×12` default arena from a committed `WCM1` map blob, walls, gems `+10`, bonus gems `+25`, symmetric bounce collision, deterministic mid-match bonus gem spawn, missing player input = `Stay` no-op).
- **Atomic Open:** Seat 0, Seat 1, and Hub verify the committed map bytes against its on-chain SHA-256 digest before signing `OpenChannel`. L1 atomically locks both seats (`ChannelLock`), escrows `stake` from each player, and reserves `2 * stake` from the hub's bond.
- **Local-First Play & Optimistic Overlay:** Browsers run `world.wasm` to predict moves locally (Local overlay), sign tick-anchored `PlayerInput`s, verify every hub-signed `HubTick` in `world.wasm` before persisting to IndexedDB, reconcile the overlay, and freeze play on any mismatch or hub equivocation.
- **Settlement, Challenge Window & Fault Proofs:** Anyone (hub or either player bypassing an offline hub) can submit `SubmitSettlement(channel_id, map_bytes, tick_log_bytes)`. Validators verify `sha256(map_bytes)` against the committed map digest and replay the entire signed tick log inside `world.wasm`. After `challenge_window` blocks, `SYS_SETTLEMENT` pays the winner, updates scores/reputation, releases locks, and returns hub reserve. Proven hub `Equivocation`, `BadTransition`, or block-counted `TimedOut` slashes the hub's `2 * stake` reserve and pays `2 * stake` to each seat (100% credit-conserving).

### 3. Streamlet Consensus & Crash Recovery (`consensus.blood`, `host/journal.mjs`, `host/validator.mjs`)

- Pure Blood state machine `consensus_step(ConsensusState, ConsensusEvent) -> (ConsensusState, Vec<ConsensusAction>)` supporting `N=4` (`f=1`, quorum `3`, deterministic leader `SHA-256("wc:v1:leader" || chain_id || epoch) % N`, 3-chain consecutive-epoch finality) and `N=1` dev mode.
- **Persist-before-send:** Every consensus event is written to a checksummed, `fsync`-flushed binary journal (`host/journal.mjs`) before broadcasting votes/proposals.
- **Recovery:** On restart, nodes replay from genesis through `world.wasm`, discarding only an incomplete torn trailing frame and halting immediately on mid-log corruption or finality conflicts.

---

## File Layout

- **Blood core (`caps: []`, `test_caps: []`):**
  - `package.blood` — manifest (`entry: "world.entry"`, `ffi: Ffi { symbols: ["wc_*"] }`)
  - `codec.blood` — bounded LE codecs, domain-separated SHA-256, Ed25519 verification, canonical signing payloads
  - `ecs.blood` — placement registry, deterministic schedule, write guard, entity/component/blob/channel/event tables, 9-root commitments, credit conservation
  - `game.blood` — Gem Rush map/sprite decoders, external blob verification, pure integer tick step, signed tick replay, equivocation & bad-transition fault verifiers
  - `chain.blood` — genesis config, 7 L1 transactions, 4-stage block execution (`Ingress -> Rules -> Reactions -> Settlement`)
  - `consensus.blood` — pure Blood Streamlet state machine (`N=1..4`, equivocation tracking, 3-chain finality, conflict halt)
  - `entry.blood` — WASM ABI (`wc_call`, `wc_sha256`, `wc_ed25519_*`, `wc_entry`)
  - `world_tests.blood` — native Blood test suite (9 tests)
  - `world.wasm` — compiled freestanding import-free WebAssembly artifact
- **Minimal Node host & Browser UI (zero external dependencies):**
  - `web/codec.mjs`, `web/wasm_client.mjs` — shared canonical ABI client (works identically in Node and browsers)
  - `web/index.html`, `web/style.css`, `web/app.mjs` — Canvas lobby + Gem Rush UI, IndexedDB persistence, sprite fallback, bad-map refusal, optimistic overlay, fault & direct-settle controls
  - `host/journal.mjs` — `fsync`-framed crash-safe binary journal
  - `host/ws.mjs` — zero-dep RFC 6455 WebSocket server
  - `host/validator.mjs` — Streamlet validator / follower / cluster runner
  - `host/hub.mjs` — local-first game operator hub + fault-injection modes
  - `host/demo.mjs` — one-command loopback 4-validator + hub + web UI server
  - `tests/run_all.mjs` — 7-gate Node/WASM/differential/consensus/recovery/HTTP+WS verification suite

---

## Commands

Activate the Blood 0.0.19 toolchain environment if not already in `PATH`:

```sh
source ~/worldchain-panel/env
```

### Check, Lint, Native Tests, and Freestanding WASM Build

```sh
blood check
blood lint
blood test
blood build world.entry --emit cdylib --target wasm32-unknown-unknown -o world.wasm
```

### Verify Reproducible Clean Build Digest

```sh
blood build world.entry --emit cdylib --target wasm32-unknown-unknown -o /tmp/wc_a.wasm
blood build world.entry --emit cdylib --target wasm32-unknown-unknown -o /tmp/wc_b.wasm
shasum -a 256 world.wasm /tmp/wc_a.wasm /tmp/wc_b.wasm
```

### Run Full Node WASM, Differential, Consensus, Journal & Live HTTP/WS Test Suite

```sh
node tests/run_all.mjs
```

### Run One-Command Interactive Loopback Demo (for Manual or Chromium Testing)

```sh
node host/demo.mjs --port 8787
# Open two browser tabs/contexts:
#   Player 0: http://127.0.0.1:8787/?seat=0
#   Player 1: http://127.0.0.1:8787/?seat=1
# Single-validator dev mode:
#   node host/demo.mjs --port 8787 --single
```

---

## Verified Guarantees & Honest Limitations

### Guarantees Verified by Tests

- **Identical Blood core everywhere:** Zero host imports in `world.wasm`; identical execution across native Blood, fresh-instance Node WASM, and browser WASM; byte-identical clean builds.
- **State separation:** `Local` and `Channel` writes into `Shared` consensus are rejected; committed external blobs never block L1 validation; all 9 state roots match an independent `node:crypto` recomputation.
- **Channel integrity & liveness escape hatch:** 25 seeded Gem Rush matches match an independent JS oracle on every tick; tampered logs fail; players can settle directly without the hub; proven hub equivocation, bad transitions, and timeouts slash reserved bonds and conserve total credits.
- **Streamlet BFT safety (`N=4, f=1`):** Safe across random drops, partitions, crashes, and 1 Byzantine equivocator; 2-equivocator control test triggers `ERR_FINALITY_CONFLICT` halt; `fsync` journals cleanly discard torn trailing frames and halt on mid-log corruption.

### Honest Limitations & Deferred Scope

1. **Unaudited pre-alpha cryptography:** Anomaly Blood `std.crypto` (SHA-256, Ed25519) is explicitly pre-alpha and unaudited. No real funds or value should ever be used.
2. **Whole-table rehashing:** State roots hash full canonical tables per block rather than incremental Sparse Merkle Trees; fast for bounded demo capacities (`<= 256` players/channels), not yet scaled to millions of entities.
3. **Hub input censorship is not cryptographically provable:** A hub can silently ignore a player's move (turning it into `Stay`) without leaving a slashable proof, or stall until timeout. Deterrence relies on public hub reputation, reserved-bond timeout slashing, and switching hubs.
4. **No external blob availability guarantee:** Committed blobs guarantee integrity (SHA-256), not availability; missing sprites degrade gracefully to the built-in fallback avatar, while missing map bytes prevent opening a match until mirrored elsewhere.
5. **Fixed genesis WASM & permissioned validators:** Upgrading game rules requires a new genesis pinning the new `world.wasm` digest; validator set membership is fixed in genesis (no dynamic staking/rotation or unmetered arbitrary user-uploaded WASM).
6. **Public-information games only:** Channel replay reveals full move logs to validators; hidden-information games (commit-reveal / ZK) are out of scope.
7. **Loopback networking:** The demo runs validators in one Node process over loopback HTTP/WS; multi-host P2P transport, NAT traversal, and DoS rate-limiting are deferred.
