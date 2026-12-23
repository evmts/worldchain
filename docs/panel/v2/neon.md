# Worldchain v2 Architecture Proposal

## 1. Boundaries & Shared Interfaces
Consensus, ECS, physics, rollback, client state, and authoring run in **Anomaly Blood 0.0.19** compiled to import-free WASM (`world.wasm` + standalone `game.wasm`). JS supplies only HTTP/SSE transport, `fsync`/IndexedDB persistence, timers, Canvas/DOM rendering, WASM instantiation, and tests. Legacy v1 history is incompatible (`WCN2` magic, fresh genesis).

**Shared interfaces:**
- `wc_call(op,in,out)->u32`: stateless LE ABI for `SimplexNode`, `Chain`, `Channel`, `ClientApp`, `AuthorApp`.
- `wc_game_call(op,in,out)->u32`: ABI (`meta`, `validate_content`, `init`, `step`, `outcome`, `render_cmds`) for standalone `game.wasm`.
- `GameSpec`: `{id, kind(Builtin|Blueprint|Wasm), digest, schema_hash, seats_min..max, tick_ms, max_ticks, lag}`.
- `SimplexAction`: `Broadcast(Vote|Cert|Proposal)`, `Fetch(view,kind)`, `Certify(view,digest)`, `Finalize(view,height,cert)`, `Timers(t_l,t_a,t_r)`.
- `UiFrame`: Blood `RenderCmd` list, devtools telemetry, host I/O intents.

## 2. Commonware Simplex BFT
Port `ref/consensus/src/simplex` (`term_length=1`, `RoundRobin` elector, existing Ed25519, `quorum=N-(N-1)/3`):
- **Votes/certs:** Domain-separated `Notarize(round,parent_view,payload)`, `Nullify(round)`, `Finalize(round,parent_view,payload)`; `2f+1` signers form `Notarization`, `Nullification`, `Finalization`. View 0 is genesis (`Floor::Genesis|Finalized`); voting starts at view 1.
- **View rules:** Entering `v` arms `t_l < t_a` (zeroed via `SkipPolicy`/`skip_budget` for inactive leaders). Leaders extend highest certified/finalized parent `v_p` with nullifications covering `(v_p,v)`. Leader `Notarize` cancels `t_l`; after ancestry/block verification, cast `Notarize`. On `Notarization`, run `certify` (`t_a` stays armed); if valid, enter `v+1` and cast `Finalize` unless `v` was nullified or leader equivocated (strict `Nullify`/`Finalize` exclusion per view). `Nullification(v)` enters `v+1`; `Finalization(v)` transitively finalizes ancestors (unchained finalization). On `t_l`/`t_a` expiry, cast `Nullify(v)`, retrying every `t_r` with best entry cert (`Finalization`>`Nullification`>`Notarization` of `v-1`).
- **Recovery/repair:** Resolver fetches missing notarizations/nullifications by view. Persist checksummed vote WAL, floor, and certs before sending; replay restores signed `Nullify` for safe retries.
- **Deferred:** BLS threshold/VRF, `term_length>1`, optimistic lookahead/pipelining, erasure coding, dynamic validators, p2p blocking.

## 3. ECS, Physics, Incremental State & Deployment
Keep v1 write-checked `Schema`/`Placement` (`Shared`, `Committed`, `Channel`, `Local`) and seven roots:
- **Incremental state:** Dirty-flagged tables, chunked row Merkle roots, and `WorldDelta` diffs avoid full re-hashing/copying.
- **ECS & physics:** Q16.16 fixed-point 2D kinematics, AABB/circle collisions, triggers, Blood `sdk/`.
- **Deployment:** `DEPLOY_GAME` commits `GameSpec` + SHA-256. Supports in-browser **Blueprint** games (native in `world.wasm`, migrating Gem Rush) and standalone **`game.wasm`** (Blood validates zero imports/floats/memory bounds; host executes fresh instances for ticks and Simplex `verify`/`certify`).

## 4. Rollback, Channels & Authoring
- **Rollback:** Blood snapshot ring buffer (`LAG` window) + prediction; late/corrected inputs rewind to `t` and re-simulate `t..now`.
- **Channels/operators:** `1..=8` seat leases, multi-game queues, bond top-up/unencumbered withdrawal, hub metrics, generalized `Forked`/`WrongRoot` proofs.
- **Client/devtools:** Blood `ClientApp`/`AuthorApp` drives play, map/entity/physics/rule authoring, playtest, deploy txs, and Simplex/ECS/rollback devtools via `UiFrame`.

## 5. Test Boundaries
- **Blood native:** Simplex safety/exclusion/recovery, Q16.16 physics, incremental=full roots, rollback=linear, WASM validator, conservation invariants.
- **Parity:** Independent Node/crypto root/cert oracle; reproducible clean-build WASM hashes.
- **Integration/Chromium:** 4-validator Simplex timeouts/nullifications/resolver/crash-at-write-point, 1-equivocator safety + 2-equivocator conflict control, second deployed game + Gem Rush, authoring->deploy->rollback->settle/fault.

