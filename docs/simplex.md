# Consensus: Simplex

Worldchain's consensus is a port of [Commonware Simplex](https://github.com/commonwarexyz/monorepo/tree/6266975a3acf92e903269e1ec4e3ffbfaff6669a/consensus/src/simplex) to Blood, in its simplest profile: a term of one view, round-robin leaders and Ed25519 signatures. It ports the state machine. It does not speak Commonware's wire format.

[`consensus.blood`](../src/consensus.blood) holds the rules and [`consensus_wire.blood`](../src/consensus_wire.blood) the types and bytes. Validators, the hub and browsers run the same code. This is experimental software with no audit and no proof.

## A view

```
                     leader                  everyone                 everyone
 enter view v ──▶ proposal + notarize ──▶ quorum of notarize ──▶ block certified ──▶ enter view v+1
      │                                                               │
      │                                                               └─▶ finalize ──▶ quorum: block and
      │ timer, or no point in waiting                                                  ancestors are final
      └─▶ nullify ──▶ quorum of nullify ──▶ enter view v+1
```

With `n` validators a quorum is `n - floor((n - 1) / 3)`. Four validators need three votes and tolerate one faulty validator.

View 0 is genesis and is final. The leader of view `v` is validator `v mod n`.

A **proposal** is a view, its parent's view and a block hash. The block commits to its parent's hash. A **certificate** is a quorum of votes of one kind for one view, by distinct validators.

A block is **certified** here when this node has executed it and holds a certificate for it. The check depends only on the block and its ancestors, so every honest validator reaches the same answer.

## Voting rules

| Vote | A validator casts it when |
| --- | --- |
| `notarize` | It is in this view, has cast neither `notarize` nor `nullify` in it, has seen one proposal from the leader, has executed the block, holds a certified or final parent, and holds a nullification for every view between the parent and this one. |
| `nullify` | It is in this view, and its timer ran out or waiting is pointless. |
| `finalize` | It holds a certified block and its notarization, has cast neither `nullify` nor `finalize` in that view, and has not seen the leader propose twice. The view may already be over. |

Safety rests on one exclusion: **no honest validator casts both `nullify` and `finalize` in a view.** Two quorums share an honest validator, so a finalized view has no nullification. A later proposal must show a nullification for every view that it skips, so it cannot skip the finalized one.

A validator that nullified a view can still certify its block later and build on it. It never votes to finalize it.

The leader builds on the newest certified view, if it can show that every later view was nullified. It proposes once per view.

A second proposal from one leader stops this node's votes in that view. If a certificate names a different block from the one this node saw first, the certificate wins. Two certificates for two blocks in one view mean that too many validators are faulty, and the node refuses the second.

## Finality

A finalization makes its block and all ancestors final. The node emits one journal entry per height. The head carries its finalization. An ancestor carries its own finalization if there is one, otherwise its notarization. The node waits until it holds a certificate for every ancestor, so each entry can be checked alone.

A block can become final in the tick that proposes it, after three message delays.

## Time

The host passes in a tick, which is the clock divided by the block interval in genesis (500 ms in the demo). Ticks affect pace and never validity.

| Rule | Ticks |
| --- | --- |
| A leader waits for the tick after the last certified block | 1 |
| Nullify if the leader has proposed nothing | 2 |
| Nullify if no block is certified | 3 |
| Repeat `nullify`, with the certificate that led into the view | 2 |
| Treat a leader as absent, if a quorum is still heard | 10 |

The two timeouts and the repeat double after each full rotation without finality, to at most 16 times these values.

A validator nullifies at once if the block is invalid, the leader nullified its own view, or the leader is absent. It does this only while fewer than `n` views are unfinalized.

**An idle chain stops.** A leader proposes only while a transaction is pending, a lease or room is present, a certified block with transactions is not final, or 16 views are unfinalized. Timers run only then, or when another validator has voted in the view. Leases count blocks, so an open lease keeps blocks coming until it expires.

## Persistence

`Persist` is the first action of any step that signs, records a certificate or finalizes. The host then works in this order:

1. Replace the node file. It holds the votes cast in every unfinalized view and any certificates about to be appended.
2. Append final blocks to the journal.
3. Send messages.

A crash loses messages, never a vote. After a restart the validator repeats its earlier vote, byte for byte. A saved state with both `nullify` and `finalize` in a view is refused, as is a missing or damaged node file.

## Repair

There is no separate resolver. Every tick each node sends a status: its final height and view, and one byte for each later view that says whether it holds a certified block, a nullification or a finalization. The receiver answers with journal entries and up to 64 missing certificates. A node that receives something it cannot connect also asks the sender directly, once per tick.

Once a view has been pruned, the node serves its finalization from the journal on a status exchange. It does not retain an extra copy to attach to timeout votes.

New certificates are broadcast once. Each tick a validator repeats its pending proposal, `notarize` or newest `finalize`.

A follower from genesis uses the same path. It checks every certificate and executes every block.

## Versions

Genesis names the consensus version. This is version 2. Version 1 was Streamlet. The version is part of the chain id, and every vote signs the chain id, so nothing carries over between versions. Node files start with their own version. **An old data directory cannot be migrated.** Start a new one.

## Bytes

Integers are little-endian. `votes` is a count, then voter `u8` and signature 64, by ascending voter. `H` is defined in [the design notes](design.md#byte-layout).

| Signed | Digest |
| --- | --- |
| `notarize` | `H("wc/simplex/notarize", chain, view, parent view, block hash)` |
| `nullify` | `H("wc/simplex/nullify", chain, view)` |
| `finalize` | `H("wc/simplex/finalize", chain, view, parent view, block hash)` |

Kinds are `notarize` 0, `nullify` 1 and `finalize` 2. A `nullify` has parent view 0 and a zero hash.

| Tag | Message | Fields |
| --- | --- | --- |
| 1 | Proposal | block, parent view, the leader's `notarize` signature |
| 2 | Vote | kind `u8`, view, parent view, block hash, voter `u8`, signature |
| 3 | Certified block | block, parent view, kind `u8`, votes |
| 4 | Status | sender `u8`, final height, final view, evidence blob |
| 5 | Transaction | blob |
| 6 | Certificate | kind `u8`, view, parent view, block hash, votes |

The block header's `epoch` field holds the view.

## Differences from Commonware

| Commonware | Here | Effect |
| --- | --- | --- |
| Terms of several views, optimistic views | One view per term | One leader change per block |
| BLS threshold and other schemes, VRF leaders | Ed25519 vote lists, round-robin leaders | Certificates grow with `n`, and leaders are predictable |
| Application certifies asynchronously | Certified means executed | A missing block delays its view |
| Payload digest, blocks sent separately | Blocks travel in proposals | No erasure coding or shards |
| Write-ahead log of votes and certificates | The whole node is saved | Simple recovery, more bytes per write |
| Resolver fetches by view | Status exchange every tick | Repair takes up to one tick |
| Lazy batch verification | Every vote is checked on arrival | More signature checks |
| Peers are authenticated and can be blocked | Neither | See the limits below |
| Leaders always propose | Idle chains stop | Not in the reference |
| Constant timeouts | Timeouts double under failure | Not in the reference |
| Votes are sent once | Pending votes repeat each tick | Not in the reference |
| Epochs change the validator set | Fixed in genesis | No reconfiguration |

The last few rows change when messages are sent. None changes which votes are allowed.

## Limits

- **Faults.** Two equivocating validators out of four can split the chain. A test does this on purpose. Two stopped validators halt it.
- **Liveness.** Progress needs a quorum whose messages arrive within the timeouts and a leader that is not faulty. The schedule is public, so an attacker who can silence each leader in turn can stall the chain.
- **Clocks.** A backward jump resets the local timers and recent-peer observations. A long pause restarts the view timeout. Repeated clock disruption can still prevent progress.
- **Pace.** Validators do not check that a leader waited for the next tick. A faulty leader can add a block early in its own view, which shortens lease deadlines slightly.
- **Idle chains.** One faulty validator can keep an idle chain changing views by nullifying. The chain then adds a block about every 16 views.
- **Storage.** The tree holds 128 unfinalized blocks. At 4,096 pending views the node refuses new ordinary rounds. Up to 128 extra slots let verified certificates repair a lagging node. If the entire quorum exhausts its store without finalizing, progress can stop. The 16 MiB byte limit can bind sooner. Check `pendingViews`, `roundCapacity`, `atCapacity` and `treeSize` on the validator's `/view`.
- **Transport.** Peers are not authenticated and statuses are not signed. A false status can waste bandwidth or delay skipping an absent leader. It cannot forge a vote.
- **Rollback.** Restoring an old copy of a data directory can make a validator vote twice. The checksum cannot detect this.
- **Evidence.** The node stops voting for a leader that proposes twice. It keeps no proof and there is no penalty.

## Tests

| Claim | Test |
| --- | --- |
| Each voting rule | [`consensus_tests.blood`](../src/consensus_tests.blood), one case per rule |
| Agreement under loss, duplication, reordering, crashes and moving partitions | [`consensus.test.mjs`](../test/consensus.test.mjs), seeded |
| One validator running as two copies cannot split or stop the chain, and two can split it | The same file |
| No honest validator breaks a voting rule, across all its crashes | The same file checks every message sent |
| Recovery from a crash at every write | [`journal.test.mjs`](../test/journal.test.mjs) |
| Four real processes, killed and restarted | [`net-consensus.test.mjs`](../test/net-consensus.test.mjs) |

These are tests of selected runs. They do not prove the protocol or this port.
