**Keep one import-free core WASM, add separately deployed game WASMs, and replace Streamlet with single-view-term Simplex.** I read the Simplex spec, `round.rs` and our consensus, host and engine interfaces. I have not audited all of `voter/state.rs` or the resolver.

## Consensus
Profile: `term_length=1`, no optimistic views, round-robin leader, quorum `n-⌊(n-1)/3⌋`.

- **Digests:** domain-separated Ed25519 over chain, view, parent view and block hash. Nullify covers chain and view.
- **Notarize:** once per view, only for a verified, unequivocated proposal, never after nullify. The parent must be finalized or certified, with nullifications for every skipped view.
- **Finalize:** once, after notarization and certification. Never after nullify or observed equivocation.
- **Nullify:** allowed after notarize, never after finalize. Retry identical bytes with the best entry certificate.
- **Advance:** on nullification, finalization or *certified* notarization. The certification timer stays armed after notarization.
- **Late work:** count finalize votes for old views. Continue certification after nullification.
- **Certify:** body available and execution matches the header.
- **Repair:** fetch the missing parent or nullification by view, then recheck ancestry.

`node.mjs` currently saves only on proposals, votes and finals. Blood should emit ordered `Persist` before `Send`, covering all three votes, certificates and certification verdicts. Restart replays them and never re-signs differently.

**Pacing:** leases last 120 blocks, so network-speed views would shrink the evidence window. Pace proposals at 500 ms. When idle, finalize slower empty blocks, because idle nullifications accumulate without bound. This changes today's "idle chain stops growing" behavior.

Defer stable terms, handoff, BLS/VRF, erasure coding and reconfiguration.

## Games
```
core.wasm --Need(module,input)--> JS runs game.wasm --result--> core.wasm
```
- **ABI:** `describe, init, step, view, result`, all bytes in and out.
- **Admission, in Blood:** reject imports, floats, SIMD, threads and start functions. Cap memory. Inject fuel and call-depth counters. Without metering, one deployed loop halts every validator.
- **Deployment:** a transaction carries the module, and state stores its hash and manifest. Bytes live in the finalized journal, so replay needs no URL. `MAX_TX` is 2,048 bytes and the current module is 740 KB, so measure a minimal game before fixing the cap.
- Port Gem Rush first, then add a physics game.

## Engine and rollback
- One undo log per tick drives rollback, dirty-table roots and devtools diffs.
- Physics: Q16.16, grid broadphase, entity-ordered contacts, fixed iterations.
- The Blood client session holds confirmed state plus an eight-tick input ring. It repeats the last remote input, then restores and resimulates on mismatch.
- **Invariant:** any arrival order produces the confirmed-only root.

## Channels and operators
Rosters of 1–8 seats change only through cosigned roster epochs. Support checkpoints, top-up, close and dispute. Operators get capacity, price, drain and evidence export.

## Authoring
`new`, `build`, `test`, `dev`, `deploy`. The browser studio edits scenes and parameters, scrubs ticks, inspects entities and plays local builds. Compiling Blood source requires the local toolchain. The UI must say so.

## Shared interfaces to freeze first
1. Consensus `Action`: `Persist, Send, Final, Need, SetTimer`
2. Game ABI and manifest
3. `Session`: `input, receive, advance, view`
4. Journal proof: block, ancestry, finalization certificate

## Tests
| Layer | Proof |
| --- | --- |
| Blood | Vote gates, codec, physics, rollback properties |
| Simulator | Partitions, equivocation, crash at every persist point, two-fault negative control |
| Node | Independent certificate and root verification |
| Coordinator | Four processes, two browsers, deploy → play → settle → restart |

Existing invariant, fraud and recovery tests stay. Only Streamlet-specific assertions change.

**First action:** freeze these four interfaces, then land Gem Rush through `Need` on the existing chain before swapping consensus.
