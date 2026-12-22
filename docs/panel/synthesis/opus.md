# Worldchain: synthesized design

Worldchain is a four-validator Zig chain whose state is an ECS world and whose block is one tick. Players share an on-chain lobby and play Gem Rush in hub-ordered channels. They settle by replaying the signed log through the same `rules.wasm` on chain. A hub that signs two histories or fails to finish a match pays both players the winner's payout.

## What I took from each input

| Input | Strength | Limitation | Choice |
| --- | --- | --- | --- |
| astra | Persist-before-send, pinned genesis manifest, independent game oracle | One signer makes agreement trivial; V8 becomes consensus-critical and unmetered | Keep all three strengths. Run validators on a metered Zig interpreter. |
| opus | Block validity never depends on external bytes; Streamlet as a pure step function | A hub fault only refunds stakes, so a losing player gains if the hub stops | Keep both strengths. Replace refunds with a hub reserve. |
| neon | `ChannelLock`, and signed blob receipt before opening | Prevote/precommit omits locking and round-change rules, which its safety needs | Keep receipts. Lock only the seat and stake. Use Streamlet. |

I use SHA-256, not Blake3, because Node's standard library can then verify every root independently.

## Consensus-critical types

```zig
const Placement = enum(u8) { shared, committed, channel }; // local types get no ID or codec
const BlobRef = struct { hash: Hash, len: u32 };
const Header = struct { chain: Hash, epoch: u64, height: u64, parent: Hash, txs: Hash, state: Hash };
const Vote   = struct { chain: Hash, epoch: u64, block: Hash, validator: u8, sig: Sig };
const Channel = struct { rules: Hash, map: BlobRef, seats: [2]PlayerId, hub: HubId,
                         stake: u64, reserve: u64, deadline: u64, phase: Phase };
const Input  = struct { channel: Hash, seat: u8, seq: u32, ack_tick: u16, ack_hash: Hash, action: u8, sig: Sig };
const Tick   = struct { channel: Hash, tick: u16, prev: Hash, inputs: Hash, state: Hash, sig: Sig };
const Tx     = union(enum) { register, move, bond, open, settle, fault }; // payloads omitted
```

**Core rule:** block validity reads only shared state and bytes inside the block.

| Placement | Agreement | Availability | Example |
| --- | --- | --- | --- |
| `shared` | Full bytes | Every validator | Lobby, credits, bonds, `rules.wasm` |
| `committed` | Hash and length | Hub and players | Map, sprites |
| `channel` | Settled result | Hub and both players | Positions, gems |
| `local` | None | One client | Camera, prediction |

The state root hashes separate roots for entities, components, resources, systems and placement. Events are derived. Votes, forks and mempool are node-local. Tables iterate by entity index, and the schedule is an explicit compile-time list.

## Consensus

Four fixed Ed25519 validators run Streamlet with one-second epochs and tolerate one Byzantine fault. The leader is `SHA-256(chain, epoch) mod 4`. Round-robin never gives four validators the five consecutive honest leaders that Streamlet's liveness proof needs when one is Byzantine. Development uses the same code with one validator.

## Happy path

1. Players register and move in the lobby.
2. Both seats and the hub sign `open`, attesting that they hold the map. The chain escrows stake `S` from each seat and reserves `2S` from the hub's bond.
3. After `open` finalizes, the hub signs 128 ticks at 10 per second. A missing input is a no-op.
4. Each input acknowledges one tick hash and expires 20 ticks later, so it cannot move to another history.
5. V8 predicts immediately. The interpreter inside `core.wasm` confirms each hub tick before the client acknowledges it. A mismatch freezes the match.
6. Anyone posts the complete log and map. Validators replay it, and payout follows a ten-block challenge window.

The hash chain means settlement checks one hub signature plus at most 256 player signatures. At opus's measured 97 µs each, that is about 25 ms. The log is about 22 KB. Fuel is capped at 50,000 per tick, or 6.4M per match.

## Failure and recovery

Because missing inputs are no-ops, **the hub alone can always finish a match**. An unsettled match at its deadline is therefore the hub's fault.

| Outcome | Winner | Loser | Hub reserve |
| --- | --- | --- | --- |
| Settled | `2S` | 0 | Returned |
| Hub fault | `2S` | `2S` | Spent |

A hub and losing player who force a fault gain nothing jointly, and the winner loses nothing.

| Event | Result |
| --- | --- |
| Hub vanishes after the last tick | Either player settles from the saved log |
| Hub vanishes earlier | Deadline passes; hub fault |
| Two signed ticks at one position | `fault` transaction during play or the challenge window |
| Signed tick that replay disproves | Hub fault |
| Map missing or corrupt | Client refuses to sign `open` |
| Sprite missing | Built-in tile |
| Two validators stop | Chain halts; deadlines count finalized blocks, so none expire |

Validators sync votes to disk before sending. Hubs do the same with ticks, because a careless restart could equivocate. Browsers store inputs and ticks in IndexedDB. One endpoint, `log?from=n`, serves live play and catch-up. Nodes recover by replaying from genesis. They discard only a torn final frame and halt on any other corruption.

## Next round

1. **Skeleton:** one validator, hub, two scripted players, on-chain replay, one command.
2. **Interpreter gate:** integer-only WASM, no imports, Zig's `mvp` CPU target. If it misses 100M fuel/s, cut ticks.
3. **Four validators:** journal, sync, simulator.
4. **Faults:** reserve, challenge window, deadline.
5. **Browser:** lobby, play, reload, settlement without the hub.

| Claim | Independent check |
| --- | --- |
| Interpreter is correct | V8 on random modules and real ticks |
| Rules are correct | JavaScript Gem Rush model written from the rules text |
| Roots are correct | Node verifier using `node:crypto` |
| Consensus is safe | Seeded loss, partition, restart and one equivocator; a control with two must conflict |
| Placement holds | Compile-fail fixtures |
| Payouts conserve credits | Fuzzed transaction sequences |
| Recovery works | Kill at every write point, compare roots |
| Browser agrees | Two headless Chrome contexts match validator state |
| Build reproduces | Two clean directories, identical digests |

## Later

- Cooperative settlement
- A second game
- Forced inputs through the chain
- Uploaded modules
- Checkpoints for long matches
- Snapshots and row proofs
- Validator rotation

## Limitations

- **A hub can censor inputs and finish the match, letting a colluder win.** Nobody can prove it. Safety here rests on the hub's reputation, so the chain publishes each hub's settled, faulted and no-op counts.
- The hub sees both inputs before ordering them.
- Hidden-information games do not work.
- Validators are permissioned, and accounts are free to create.
- Gem Rush has no randomness, which avoids leader-biased seeds.
- Interpreter speed is unmeasured.

**Next action:** approve the hub-reserve rule, because it fixes the `open` format and every payout path.
