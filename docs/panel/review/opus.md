# Phase 4 comparative review

**Disclosure:** I wrote the Opus lane, so discount my ranking accordingly. I read code and tests and ran nothing. Every defect below is found by inspection, and every pass claim belongs to the lane that made it.

## Verdict

| Order | Lane | Reason |
| --- | --- | --- |
| 1 | Opus | Only lane that combines enforced placement on a general engine, epoch-gated BFT voting, browser-verified blocks and restart-safe hubs |
| 2 | Astra | Smallest and clearest, with the most independent verifier; one authority and a fixed-size world |
| 3 | Neon | Best hub economics, but consensus has a safety hole and a hard stop at 1,023 blocks |

**Best base: Opus.** Its worst defect is a small bounds fix. Neon needs its voting rule and block storage reworked. Astra needs a new consensus layer and a new engine.

## Opus

**Strengths**
- **Placement is enforced at the write path.** `put`, `del` and `spawn` check the active system, the table's realm and the row size (`opus/src/ecs.blood:192-247`). `opus/src/ecs_tests.blood:24-62` covers undeclared, misplaced, wrong-size and ownerless writes.
- **Votes are safe across epochs.** Proposals must match the current epoch, and votes only move forward (`opus/src/consensus.blood:323,335,344`). State is saved before messages leave (`opus/host/node.mjs:89-106`).
- **Browsers verify blocks.** They run the same node without voting (`opus/web/runtime.mjs:62-75`).
- **Hubs survive restarts.** The hub saves each tick before sending it and resumes unfinished matches (`opus/host/hub.mjs:121-131,142-151`).
- **The safety checker can fail.** Two equivocators split the chain, and the test detects it (`opus/test/consensus.test.mjs:146-156`).

**Risks**
- **A leader can brick itself.** `add` refuses at 64 unfinalized blocks (`opus/src/consensus.blood:304`), but `propose` pushes without checking (`:293`), and `decode` rejects more than 64 (`:129`). The 65th block is saved and can never be loaded. Notarized blocks never age out (`:233`), so a long finality stall can trigger this.
- **Liveness is overclaimed.** `opus/README.md:104` says one faulty validator cannot stop the chain. Leaders rotate round-robin (`opus/src/consensus.blood:174`), so four validators with one Byzantine never get the five consecutive honest leaders that Streamlet's proof needs. My own synthesis warned about this. Eight seeds are not a proof.
- **Expiry is too cheap.** A hub that abandons a match gets a record mark and loses no credits (`opus/src/chain.blood:198-207`).
- **Forged player input has no penalty.** The client freezes on `BadInput` and accuses only on `Diverged` (`opus/web/client.mjs:203-211`).
- **A hub can skip its own settlement.** If it crashes after the last tick, `resume` marks the match done without submitting (`opus/host/hub.mjs:142-151`). Players can still settle.

**Test gaps**
- The page runs against a stub DOM (`opus/test/page.mjs:1-24`), not a browser.
- Nothing tests the 64-block cap or a long chain.
- The reference verifier reads the registry from the engine it checks (`opus/test/ref.mjs:18-24`).

**Reusable:** `ecs.blood`, the vote rule, hash-chained ticks, nonce-free settlement transactions, and the kill-at-every-write test (`opus/test/journal.test.mjs:25-50`).

## Astra

**Strengths**
- **The placement check covers actual changes.** `writable` compares the world before and after each system against the schema (`astra/src/ecs.blood:63-75`). Every transition calls it (`astra/src/chain.blood:102,107,116`).
- **The hub cannot forge play.** It holds no signing role, and moves sign the full prefix (`astra/src/game.blood:50-58,100-107`).
- **The verifier is independent.** It hard-codes the schema and recomputes roots, header and signature with `node:crypto` (`astra/test.mjs:31-53`). Tests flip every block byte and try every truncation (`:80-81`).
- **Browsers replay every block** from genesis (`astra/client.mjs:82-85,117-123`).

**Risks**
- **Anyone can cancel any match.** `/tx` commits the unsigned one-byte tick `[0]` from any client (`astra/server.mjs:95`, `astra/src/chain.blood:109-110`). Matches expire after 100 blocks (`:39,104-106`), so a losing player can void a loss with about 100 POSTs. The README says other blocks advance deadlines but not that strangers can create them.
- **One authority signs everything.** The README discloses that it can censor, equivocate or halt.
- **It is not a general engine.** The world is a fixed 616-byte array with eight seats and four tables (`astra/src/ecs.blood:5-15`). It has no spawn, despawn or queries.
- **Committed state is one genesis sprite.** Players cannot publish content.

**Test gaps:** no automated browser test, no hostile-tick test, and fuzz input that varies length but not content (`astra/src/chain_tests.blood:115-124`).

**Reusable:** the before/after check, the hard-coded verifier, the exhaustive corruption tests, and `verify.sh`'s clean-build comparison.

## Neon

**Strengths**
- **Hub misbehavior costs money.** Channels reserve twice the stake. Equivocation, bad transitions and timeouts all slash (`neon/chain.blood:613-706,766-834,887-914`).
- **Credits are checked every block** (`neon/ecs.blood:735-757`, `neon/chain.blood:916`).
- **Validator equivocation is recorded, and a finality conflict halts the node** (`neon/consensus.blood:538-560,590-604`).
- **The game has an independent JavaScript oracle** across 25 matches (`neon/tests/run_all.mjs:137-204,378-410`).

**Risks**
- **Consensus is unsafe with one Byzantine validator.** `OnProposal` never compares the block's epoch with the current epoch (`neon/consensus.blood:696-823`). Leaders are predictable (`:118`), so a validator can find two future runs of three epochs that it leads and send both branches at once. With chosen message order, honest nodes vote for both and finalize conflicting blocks. This contradicts the `f=1` guarantee at `neon/README.md:116`.
- **The chain stops after 1,023 blocks.** Storage is capped (`neon/consensus.blood:4,784-786`), and pruning clears world bytes but never removes blocks (`:620-628`). At 350 ms per epoch, that is about six minutes of continuous activity. The timer swallows the error (`neon/host/demo.mjs:364-366`), and the README does not mention the limit.
- **The placement guard checks constants, not writes.** `CommitBlob` checks only `BLOB_META`, then changes the hub record (`neon/chain.blood:572,594`), which that system may not write (`neon/ecs.blood:83`).
- **Restarts fail.** The demo always re-registers its hub (`neon/host/demo.mjs:179`). Hub sessions live in memory (`neon/host/hub.mjs:19-24`), so a restarted hub can sign conflicting ticks and slash itself.
- **Honest hubs can be slashed.** Two matches that finish before the next block reuse one nonce (`neon/host/hub.mjs:253-268`). The second settlement fails, and its timer then stops (`:94-100`).
- **Browsers trust server JSON** for world state (`neon/web/app.mjs:755-758,787-789`).

**Test gaps:** the consensus fault test covers one seed and 14 epochs (`neon/tests/run_all.mjs:611-761`). Nothing tests out-of-epoch proposals, long chains, demo or hub restarts, concurrent settlements, or a real browser.

**Reusable:** reserve accounting, timeout slashing, equivocation records, the conservation check, and the every-byte journal cut (`neon/tests/run_all.mjs:884-892`).

## Changes to make on the Opus base

1. **Fix the tree cap.** Check it in `propose`, define how a full tree recovers, and test a stall past 64 blocks.
2. **Fix the liveness claim.** Use Neon's hash-selected leader (`neon/consensus.blood:118`), or state the limit in the README. Keep Opus's epoch check either way.
3. **Charge the hub for expiry**, using Neon's reserve model. Missing inputs count as no-ops, so a live hub can always finish a match.
4. **Record validator equivocation and halt on finality conflict**, from Neon.
5. **Check credit conservation in every block**, from Neon. Opus checks it only in tests.
6. **Add Astra's before/after diff as a test oracle**, so a bug in `put` cannot hide itself.
7. **Hard-code the registry in the reference verifier** and add exhaustive byte-flip and truncation tests, from Astra.
8. **Submit finished matches when a hub resumes.**

Do not merge the codebases. Port each behavior with a failing test first.

## Gaps in all three lanes

- No lane ships an automated test in a real browser, although the brief asks for browser execution.
- No lane can prove that a hub ignored or delayed a move.
- All three depend on Blood's pre-alpha cryptography.

## Next action

Write the failing 65-block test against `opus/src/consensus.blood:293`, then fix it before porting anything else.
