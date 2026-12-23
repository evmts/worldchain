# Worldchain v2 review

The three independent proposals are [Opus](opus.md), [Astra](astra.md) and [Gemini Neon](neon.md). They record alternatives considered before implementation. Follow the [protocol](../../design.md), [client](../../arcade.md) and [wallet](../../wallet.md) guides for the implemented behavior.

Opus led implementation. After reading the proposals the panel divided the work by subsystem. This round produced one integrated v2 codebase. The [original comparison](../README.md) covers the earlier independent chain implementations.

| Area | Choice and reason |
| --- | --- |
| Consensus | Opus ported the single-view Simplex rules. A pure Blood transition returns actions, with persistence before messages. The same engine verifies finality for the browser. |
| Wallet | Opus implemented scoped grants and separate nonce lanes in Blood. Browser passkeys unlock the root for exceptional approvals. Ordinary play uses a limited key. |
| Game authoring | Opus implemented a bounded WASM compiler, validator and interpreter. A new game can use existing validators and still fit in a settlement transaction. |
| Rooms | Opus implemented unanimous membership changes, private checkpoints and a multiplayer race. These rooms cannot award public scores. |
| Rollback | Astra separated verified history from speculative input and implemented bounded replay, metrics and tests. |
| Physics | Neon implemented fixed-point physics, scene deltas, a pathfinder and two local examples to check cross-game reuse. |
| Client | The integration connects the Blood arcade state machine, SDK, wallet and network to the browser and CLI. The earlier Tevm Games arcade informed the play and creation flows. |

## Cross-review

Each reviewer saw the integrated work in progress. Findings were checked against the merged sources and the upstream protocol. Some reviews preceded later edits and test additions.

- **Consensus.** Persist observed leader equivocation and delayed certification. Restart timers on backward clock corrections and long pauses. Bound the snapshot tree and reserve certificate space for catch-up. The [time and storage limits](../../simplex.md#limits) still matter.
- **Votes.** A review questioned whether a validator receiving a notarization out of order must first have every skipped-view proof. The [reference parent rule](https://github.com/commonwarexyz/monorepo/blob/6266975a3acf92e903269e1ec4e3ffbfaff6669a/consensus/src/simplex/actors/voter/state.rs#L1824-L1864) exempts ordinary term starts. Every view here starts a term. A validator must check the parent and skipped views before voting to notarize. A later quorum certificate can arrive first. Final journal entries wait for certified ancestry.
- **Wallet.** Refresh the stored grant before rotation, recover after a lost submission, pin signing keys by match and invalidate retained room signers on lock.
- **Rooms.** Reject conflicting proofs at one sequence, preserve the last agreement across a split step, constrain renewal after revocation and validate membership when drafting.
- **Games and client.** Preserve change stamps on undo, test patrol deaths, accept independent cartridges, keep drafts and cached games available offline and suppress a late signature after leaving a queue.

## Ordered event streams

All three proposals kept ordering local to each game. Opus led [room recovery](../../rooms.md#what-a-client-saves). Astra tested [reconstruction from genesis](../../../test/streams.test.mjs) in a fresh engine after discarding the recorded state roots. Neon's physics work informed the [practice replay](../../physics.md#replaying-practice) format. The integrated version packs one byte per tick in memory and exports ordinary arrays so JSON round trips preserve every input.

Cross-review led to tests for interrupted writes, retrying an early message, validating a step before calling custom rules, restoring the exact settlement transaction and rejecting invalid replay settings. [The design](../../design.md#ordered-event-streams) identifies the inputs and derived state for each stream.

## Boundaries

The browser and host still use JavaScript for platform integration. The two-seat settlement path runs bounded grid games. Physics games run locally. The room SDK needs a transport. General networked physics, 3D rendering, native engine integrations, a public validator network, account recovery and real operator payouts remain outside this build.

[Executed checks](../../verification.txt) cover specific scenarios. The review and tests provide no formal proof or independent security audit.
