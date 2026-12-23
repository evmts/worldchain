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

The host passes in a tick, which is the clock divided by the block interval in genesis. `prepare` in [`network.mjs`](../host/network.mjs) sets 2,000 ms for a new network unless `epochMs` overrides it. Validators, the hub and browsers all read the interval from genesis. Ticks affect pace and never validity.

| Rule | Ticks |
| --- | --- |
| A leader waits for the tick after the last certified block | 1 |
| Nullify if the leader has proposed nothing | 2 |
| Nullify if no block is certified | 3 |
| Repeat `nullify`, with the certificate that led into the view | 2 |
| Treat a leader as absent, if a quorum is still heard | 10 |
| Build on a certified block that is still not final, on an otherwise idle chain | more than 4 |

At 2,000 ms a leader has 4 s to propose and a view has 6 s to certify a block. An absent leader is skipped after 20 s of silence. An idle leader does not wait for a tick: a transaction that reaches it is proposed at once, because the last block certified in an earlier tick.

The two timeouts and the repeat double after each full rotation without finality, to at most 16 times these values.

A validator nullifies at once if the block is invalid, the leader nullified its own view, or the leader is absent. It does this only while fewer than `n` views are unfinalized.

**An idle chain stops.** A leader proposes only while a transaction is pending, a lease or room is present, a certified block with transactions is not final, any certified block has stayed open for more than 4 ticks, or 16 views are unfinalized. Timers run only then, or when another validator has voted in the view. Leases count blocks, so an open lease keeps blocks coming until it expires.

A settled or faulted lease, a live room and a closed room also keep blocks coming until their rows are removed. A clock cannot replace those blocks. Validators would disagree about when a challenge window ended, and height would no longer prove it. See [the cost](#limits).

## Block payload

A block carries at most 64 transactions, 2,048 bytes each and **8,192 bytes together**. The sum counts whole signed transactions without their length prefixes. Decoding, execution and the builder each enforce it, so an oversized block is refused even with a quorum of signatures.

- **Admission.** Each node holds at most 128 transactions. Up to 120 can be ordinary transactions. Four slots are reserved for settlements and another four for fault proofs. Either kind can use spare ordinary capacity. A node checks each transaction under the normal rules before accepting or relaying it. An identical resend occupies no extra slot.
- **Order.** Settlements and fault proofs share one queue in arrival order. They move ahead of ordinary traffic if every previously applicable transaction still applies. A settlement that depends on a pooled opening waits behind it. Ordinary transactions retain their order. Admission and pruning replay the whole pool without block limits. A node never evicts a valid transaction to admit another.
- **Packing.** The builder follows that order and skips transactions that no longer apply. The first applicable transaction that does not fit ends the block. Smaller ones behind it wait too. The cost is up to 2,047 unused bytes in a full block. These are local scheduling choices. Validators still judge the actual order in the proposed block.
- **Optimistic view.** It shows the final or tip state plus the next block, not the whole pool. An account with more than one block of its own transactions waiting cannot take its next nonce from this view. The node refuses a transaction signed with it (`WrongNonce`).

## Limits counted in blocks

These did not change with the interval, so they last four times as long at 2,000 ms.

| Limit | Blocks | At 500 ms | At 2,000 ms |
| --- | --- | --- | --- |
| Lease, with its settlement and evidence window | 120 | 1 min | 4 min |
| Longest wait for an opening | 60 | 30 s | 2 min |
| Closed room stays readable | 61 | 30.5 s | 2 min 2 s |
| Longest room term | 7,200 | 1 hour | 4 hours |
| Longest access grant | 172,800 | 1 day | 4 days |

The wallet converts minutes to blocks with the interval from genesis, so a 60-minute grant is 1,800 blocks at 2,000 ms.

## Persistence

`Persist` is the first action of any step that signs, records a certificate or finalizes. The host then works in this order:

1. Replace the node file. It holds the votes cast in every unfinalized view and any certificates about to be appended.
2. Append final blocks to the journal.
3. Send messages.

A crash loses messages, never a vote. After a restart the validator repeats its earlier vote, byte for byte. A saved state with both `nullify` and `finalize` in a view is refused, as is a missing or damaged node file.

## Repair

There is no separate resolver. Each tick a validator sends a status with its final height and view, and one byte for each later view that says whether it holds a certified block, a nullification or a finalization. The receiver answers with journal entries and up to 64 missing certificates. A node that receives something it cannot connect also asks the sender directly, once per tick.

Once a view has been pruned, the node serves its finalization from the journal on a status exchange. It does not retain an extra copy to attach to timeout votes.

New certificates are broadcast once. Each tick a validator repeats its pending proposal, `notarize` or newest `finalize`.

A follower from genesis checks certificates and executes the blocks. The browser uses the hub stream for finalized blocks and periodically polls peers for missing blocks even while the stream is open. An idle background page can suspend the stream and resume from local state. The [mobile guide](mobile.md) describes the optional checkpoint trust boundary.

## Versions

Genesis names the consensus version. This is version 3. Version 1 was Streamlet. Version 2 was Simplex without the 8,192-byte block limit. The version is part of the chain id, and every vote signs the chain id, so nothing carries over between versions. Node files start with their own version. **An old data directory cannot be migrated.** Start a new one.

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
- **Blocks without transactions.** One open lease costs up to 120 blocks and one room up to 7,200, renewed at each checkpoint. A block without transactions and its three-vote certificate take 346 bytes, by the layout below. At one every 2 s that is 14.9 MB a day before transport overhead. Full blocks add up to 354 MB of transactions a day, so a phone cannot follow a saturated chain within 100 MB.
- **Congestion.** The reserves protect against a flood of ordinary traffic. Enough valid settlements or fault proofs can still exhaust their own capacity. A node may return `Full` and an unconfirmed proof can miss its deadline.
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
| 8,192 bytes pass and 8,193 fail when decoding, executing and building | [`chain_tests.blood`](../src/chain_tests.blood) |
| Settlements and fault proofs get priority, dependencies survive pruning and expiry ends an idle chain | [`consensus_tests.blood`](../src/consensus_tests.blood) and [`block-limit.test.mjs`](../test/block-limit.test.mjs) |
| Recovery from a crash at every write | [`journal.test.mjs`](../test/journal.test.mjs) |
| Four real processes, killed and restarted | [`net-consensus.test.mjs`](../test/net-consensus.test.mjs) |

These are tests of selected runs. They do not prove the protocol or this port.
