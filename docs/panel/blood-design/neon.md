# Worldchain · Blood 0.0.19 Plan

## 1. Blood-Only Supersession

All ECS, codecs, crypto, game rules, transitions, Streamlet consensus, and validation run in **Anomaly Blood 0.0.19** (`caps: []`, `test_caps: []`, standard packages, no compiler changes, no Zig). Build one import-free, integer-only `world.wasm` via `blood build world.entry --emit cdylib --target wasm32-unknown-unknown -o world.wasm`, with `ffi: Ffi { symbols: ["wc_*"] }` in `package.blood` and root-entry references retaining every `@export("wc_*")`. Node (validators, hub) and browsers run identical `world.wasm`, exchanging canonical little-endian buffers via `memory`, `blood_alloc`, and `blood_free`. Node handles only HTTP/WS, `fsync`-framed journals, timers, Canvas/IndexedDB UI, and independent verification.

## 2. Preserved Architecture (Astra + Opus + Neon)

- **ECS & Placement:** Explicit Blood modules, fixed-index tables, static read/write masks, and schedule `Ingress->Rules->Reactions->Settlement` replace Zig `comptime`. Tiers: `shared` (lobby, nonces, scores, bonds/reputation, `ChannelLock`, channels), `committed` (`(kind,len,digest,publisher)` for maps/sprites; SHA-256 verified off-chain, built-in sprite fallback), `channel` (match ECS), `local` (camera, animations, Tevm-MUD optimistic overlay—omitted from Blood consensus). Commit SHA-256 `StateRoots` (entities, components, resources, systems, placement, blobs, channels) and mirrored `event_root`. **Core rule:** block validity reads only `shared` state and block-embedded bytes.
- **Consensus & Durability:** Pure Blood Streamlet `step(state,event)->actions` for 4 Ed25519 validators (`f=1`, 3/4 quorum, leader `SHA-256(chain,epoch)%4`, 3-chain finality; `N=1` dev). External `GenesisManifest` pins `world.wasm` SHA-256, schema/schedule hashes, and bounds. Persist-before-send journals replay from genesis, discarding only a torn trailing frame and halting on corruption/equivocation.
- **Channels & Gem Rush:** 2-player, 16x16, 128-tick integer game (10 Hz, missing input=no-op, tick-anchored inputs). Seats and hub sign `Open` after verifying map bytes; L1 sets `ChannelLock`, escrows `S`/seat, reserves `2S` from hub bond. Browsers predict via `world.wasm`, verify hub ticks before IndexedDB persistence, and freeze on mismatch. Anyone posts `Settle(channel,map,log)` for on-chain `world.wasm` replay plus 10-block challenge window. Block-counted timeout, equivocation, or bad tick triggers `Fault`, paying `2S` each from hub reserve.

## 3. Tradeoffs & Limits

- **Pinned `world.wasm` vs. interpreter:** Fresh bounded `world.wasm` instances give immediate browser/chain parity without a Blood WASM interpreter; defers uploaded modules.
- **Always-replay vs. `CoopSettle`:** Single verified replay path prevents collusive invalid results and exercises on-chain WASM every match; defers 3-sig shortcut.
- **Honest limits:** Blood crypto is pre-alpha/unaudited (no real funds); permissioned validators; no hidden-information games; unprovable input censorship relies on published hub metrics and relay switching.

## 4. Implementation & Test Gates

1. **Core & ECS:** Bounded codecs (reject bad tags, duplicates, unsorted rows, overflow, trailing bytes), placement, `ChannelLock`, `StateRoots`, `event_root`, Blood SHA-256/Ed25519. *Gate:* `blood check/lint/test`, invalid-placement fixtures, independent `node:crypto` verifier.
2. **Gem Rush & WASM:** Game rules, `wc_*` ABI. *Gate:* native Blood vs. `world.wasm` vs. JS oracle; seeded codec and credit-conservation fuzzing; matching `world.wasm` SHA-256 across two clean builds.
3. **Streamlet & Recovery:** Pure `step`, 4-node loopback, `fsync` journal. *Gate:* seeded partition/drop/restart + 1-equivocator safety, 2-equivocator conflict control, kill-at-every-write-point replay parity.
4. **Hub, Browser & Demo:** Local hub, Canvas/IndexedDB client, one-command loopback demo. *Gate:* two headless browsers pass lobby, play, overlay reconciliation, bad-map refusal, sprite fallback, hub-kill `Settle`, `Fault` slashing, restart root match.

