# Phase 4 Comparative Review

Across `design/`, `synthesis/`, and `blood-design/`, all three lanes converged on one import-free Anomaly Blood 0.0.19 `world.wasm`, SHA-256 + Ed25519 commitments, separate category roots, and block validity independent of external blob downloads. Assessing the submitted code and test harnesses against the brief—prioritizing protocol correctness and simplicity over size—yields a clear ordering.

## Ordering & Best Base

1. **`opus` (Best Base)** — Satisfies the full brief with the cleanest architecture, real multi-process 4-validator Streamlet, structural ECS placement shared by chain and match worlds, verifying browser clients, lag-tolerant channels, and the strongest test evidence.
2. **`astra`** — Narrower scope (single authority, hardcoded 8-seat tic-tac-toe, no hub accountability), but crisp, small, and disciplined at its trust boundaries (pre-instantiation WASM check, genesis pinning, browser block replay, atomic `fsync` logs).
3. **`neon`** — Broad protocol features (hashed Streamlet leader, bond reserve + timeout slashing, challenge window), yet ~2× `opus`'s size with critical trust-boundary and consensus-safety bugs (self-verifying WASM, non-verifying browser, silent double-voting past cap, advisory placement, in-process validators, unpersisted hub).

---

## 1. `opus`

### Strengths
- **Structural ECS & placement:** `lanes/opus/src/ecs.blood:100-114` statically rejects misplaced system writes; `World.spawn`/`World.put` (`lanes/opus/src/ecs.blood:199-243`) enforce placement, fixed row sizes, and writer permissions on every write across both `Realm.Chain` and `Realm.Match` (`lanes/opus/src/schema.blood`).
- **Mirrored events & roots:** Seven separate roots (`lanes/opus/src/ecs.blood:318-346`) plus `events_root` (`lanes/opus/src/chain.blood:468`), independently verified with `node:crypto` (`lanes/opus/test/ref.mjs:18-37`) and proven rebuildable from events alone (`lanes/opus/test/engine.test.mjs:90-101`).
- **Execution boundary & real network:** Pre-compile SHA-256 check and fresh WASM instance per call (`lanes/opus/web/world.mjs:75-99`). Four validators and a hub run as separate OS processes (`lanes/opus/host/network.mjs:43-51`); hubs and browsers run the same Blood `Node` as verifying observers (`lanes/opus/web/client.mjs:31-36`).
- **Channels & overlays:** Hash-chained, lag-tolerant (`LAG = 7`) channels compress settlement to ≤17 signatures (`lanes/opus/src/channel.blood:14,123-138,197-209`). Both lobby (`lanes/opus/src/chain.blood:494`) and match (`lanes/opus/web/client.mjs:176-180`) use optimistic overlays; the hub persists ticks before emitting (`lanes/opus/host/hub.mjs:129`).

### Correctness Risks
- **Round-robin leader election:** `lanes/opus/src/consensus.blood:174` uses `epoch % n.validators.len()`, contradicting `synthesis/opus.md:45`'s own warning that round-robin with `f = 1` prevents Streamlet's liveness guarantee against an adversarial leader.
- **`MAX_TREE` stall:** `lanes/opus/src/consensus.blood:233` keeps all notarized blocks until `finalize`; if finality stalls across 64 notarized blocks (`MAX_TREE = 64`, line 14), `Node.add` (`line 304`) permanently rejects new blocks with `Full`.
- **Incomplete fraud proofs:** `Fault.check` (`lanes/opus/src/channel.blood:272-289`) calls `run.step(...)` before comparing `root`, so a hub signing an out-of-range action/lag code fails with `BadInput` instead of slashing. `Session.commit` (`line 463`) returns `BadInput` on forged seat signatures, which `lanes/opus/web/client.mjs:207` freezes on without accusing. Line 201 also ignores ticks with `n < m.view.tick` instead of checking live equivocation.
- **Unchecked local persistence & genesis pinning:** `lanes/opus/host/node.mjs:75-81` loads `node.bin` without a checksum and `Node.decode` (`lanes/opus/src/consensus.blood:117`) skips root/vote validation; `Session.decode` (`lanes/opus/src/channel.blood:374`) skips `map_digest` and `seat_sigs.len() == run.acks.len()`, risking `u64` underflow in `Session.absorb` (`line 455`). `lanes/opus/web/ui.mjs:33` only pins `chainId` when `#chain=` is in the URL.
- **Minor edges:** `on_proposal` (`lanes/opus/src/consensus.blood:323`) rejects any proposal with `epoch != n.epoch` (clock-skew fragile); `lanes/opus/host/hub.mjs:143-149` skips re-submitting settlement if the hub crashed after tick 64; `lanes/opus/web/client.mjs:188` drops a second action sent within the same tick; `lanes/opus/src/chain.blood:284` allows lobby `walk` while seated.

### Reusable Pieces & Test Gaps
- **Reusable:** Entire Blood ECS/channel/chain/consensus core, `web/world.mjs`, `web/client.mjs`, `host/network.mjs`, `test/ref.mjs`, and multi-process/simulation test harnesses.
- **Test gaps:** No real browser run (`lanes/opus/test/page.mjs` stubs DOM/IndexedDB, noted at `lanes/opus/README.md:104-105`); no tests for invalid-code `WrongRoot` proofs, corrupt `node.bin`, hub crash between tick 64 and settlement, `MAX_TREE` exhaustion, or network bad-map open refusal.

---

## 2. `astra`

### Strengths
- **Minimal, auditable core:** ~630 Blood lines, single `wc_step` export (`lanes/astra/src/main.blood:52`), fresh WASM instance per call (`lanes/astra/engine.mjs:14-27`), and post-hoc byte-diff write checking (`lanes/astra/src/ecs.blood:63-74`).
- **Strong host/browser hygiene:** Verifies `world.wasm` SHA-256 before instantiation (`lanes/astra/server.mjs:34`, `lanes/astra/client.mjs:120`), pins genesis in `localStorage` (`lanes/astra/client.mjs:119`), replays every block from genesis in the browser (`line 85`), uses temp+`fsync`+rename+dir-`fsync` persistence (`lanes/astra/server.mjs:14-27`), and includes an automated clean-build digest check (`lanes/astra/verify.sh:9-21`).

### Correctness Risks & Brief Shortfalls
- **No multi-validator consensus:** Single authority signs blocks (`lanes/astra/src/chain.blood:130-156`) inside the same process as the hub (`lanes/astra/server.mjs:30-115`); no BFT safety or consensus simulation tests.
- **Non-general ECS & missing commitments:** Fixed 616-byte layout of 8 static seats permanently paired into 4 tables (`lanes/astra/src/ecs.blood:32-48`), no dynamic entities, no mirrored events, and no channel root (`lanes/astra/src/game.blood:19-23`, deviating from `blood-design/astra.md:14`).
- **Protocol quirks:** `ready` (`lanes/astra/src/chain.blood:13-24,43-70`) omits opponent key, opponent nonce, and `validUntil` (deviating from `blood-design/astra.md:19`), consenting blindly to any opposite registrant. `follow` (`lines 120-156`) overwrites `s[64..96]` after committing `root(s)`, so `root(after)` never matches the header's `worldRoot` (`lanes/astra/test.mjs:41` patches bytes `64..96` back). No hub bonds/faults; a losing player can stall 100 blocks to force unpaid expiry; `lanes/astra/client.mjs:62,92` hides Settle when `frozen` even with a terminal log, and `frozen` does not survive reload.

### Reusable Pieces & Test Gaps
- **Reusable:** Browser genesis pinning (`lanes/astra/client.mjs:119-120`), directory-`fsync` journal pattern (`lanes/astra/server.mjs:14-27`), and post-hoc column-diff invariant checks (`lanes/astra/src/ecs.blood:63-74`).
- **Test gaps:** No browser automation (`lanes/astra/README.md:23`); no consensus fault/fork/partition tests; `seeded malformed envelopes` (`lanes/astra/src/chain_tests.blood:115-123`) only tests slices of repeated `0xFF` bytes.

---

## 3. `neon`

### Strengths
- **Protocol features:** Hashed Streamlet leader (`lanes/neon/consensus.blood:118`), explicit `ERR_FINALITY_CONFLICT` halt (`line 596`), `2 * stake` hub bond reservation + timeout slashing + challenge window (`lanes/neon/chain.blood:839-911`), per-block credit conservation (`lanes/neon/ecs.blood:735`), and `BadTransition` verification catching out-of-range hub actions without framing honest hubs (`lanes/neon/game.blood:632-701`).
- **Verification breadth:** 9-root `node:crypto` check, 25-match differential JS oracle, 200-input codec fuzz, and byte-by-byte torn-tail `fsync` journal recovery (`lanes/neon/host/journal.mjs:62-112`, `lanes/neon/tests/run_all.mjs:908-939`).

### Correctness Risks
- **Self-circular WASM verification & shared instance:** `lanes/neon/web/wasm_client.mjs:40` instantiates untrusted `world.wasm` and calls its own `wc_sha256` to verify its digest; `lanes/neon/web/app.mjs:780` and `host/demo.mjs` pass `freshPerCall: false`.
- **Browser skips L1 verification:** `lanes/neon/web/app.mjs:755` trusts server-pushed JSON `world_update` snapshots rather than verifying blocks/votes in WASM.
- **Unbounded arrays break consensus safety:** `lanes/neon/consensus.blood:811` silently stops recording `voted_epochs` at `MAX_VOTED_EPOCHS = 2048` (`line 5`), enabling double-voting; `blocks` halts permanently at `MAX_BLOCKS_STORED = 1024` (`line 784`), `observed_votes` stops at `4096` (`line 861`), unnotarized parents fail instead of buffering (`line 750`), and any future proposal advances `current_epoch` (`line 804`).
- **Advisory placement & non-ECS match:** `check_write` (`lanes/neon/ecs.blood:113`, `lanes/neon/chain.blood:424-427`) is manually called with hardcoded dummy sizes while `WorldState` exposes raw public `Vec`s (`lanes/neon/ecs.blood:329`) and `MatchState` (`lanes/neon/game.blood:50`) is not an ECS world.
- **Economic, host & client flaws:** `RegisterHub` (`lanes/neon/chain.blood:553`) mints free bond credits and `OpenChannel` (`line 619`) allows `hub == seat` (self-slash drain); zero lag tolerance drops moves >1 tick late (`lanes/neon/host/hub.mjs:126`); `lanes/neon/web/app.mjs:412` freezes on duplicate-tick messages without checking `hubSig`; `line 691` writes `p.name` via `innerHTML` (XSS); `line 80` uses deterministic non-random seeds; validators run in-process with no network transport (`lanes/neon/host/validator.mjs:176`) and `host/hub.mjs` has no disk persistence.

### Reusable Pieces & Test Gaps
- **Reusable:** Hashed leader formula (`lanes/neon/consensus.blood:118`), `ERR_FINALITY_CONFLICT` safety halt (`line 596`), out-of-range action fault check (`lanes/neon/game.blood:632-701`), credit-conservation check (`lanes/neon/ecs.blood:735`), and torn-tail journal byte-sweep test (`lanes/neon/tests/run_all.mjs:908-939`).
- **Test gaps:** No automated test exercises `web/app.mjs` or real browsers; no automated clean-build reproducibility script; no multi-process validator/hub test; no tests for cap exhaustion, unverified-sig freeze, or `hub == seat`.

---

## Concrete Improvements to Apply to `opus`

1. **Hashed Streamlet leader & finality-conflict halt (from `neon`):** Replace round-robin at `lanes/opus/src/consensus.blood:174` with `SHA-256(chain, epoch) % n` (`lanes/neon/consensus.blood:118`), add explicit conflict-halt checks on finalization (`lanes/neon/consensus.blood:596`), and bound/prune stale notarized branches so `MAX_TREE` (`lanes/opus/src/consensus.blood:304`) cannot halt liveness.
2. **Close hub fault & persistence gaps (from `neon` & `astra`):** Extend `Fault.check` (`lanes/opus/src/channel.blood:272-289`) to slash hubs that sign out-of-range action/lag codes (`lanes/neon/game.blood:632-701`), check live equivocation on older ticks in `lanes/opus/web/client.mjs:201`, checksum/validate `node.bin` and `Session.decode` (`lanes/opus/host/node.mjs:75`, `lanes/opus/src/channel.blood:374`), and re-submit unsettled finished matches in `lanes/opus/host/hub.mjs:143`.
3. **Browser genesis pinning & credit invariant (from `astra` & `neon`):** Pin `chainId` in IndexedDB on first boot (`lanes/opus/web/ui.mjs:33`, patterned after `lanes/astra/client.mjs:119`), enforce credit conservation inside `chain.frame` (`lanes/neon/ecs.blood:735`), and add a real headless Chromium E2E test plus byte-level torn-tail journal tests (`lanes/neon/tests/run_all.mjs:908-939`).

