# Worldchain: design and test plan

Worldchain is a four-validator Zig chain whose state machine is an ECS world. Each block is one tick. Each component type declares where its bytes live, and validators reject blocks that break that declaration. Players share one on-chain lobby, play in hub-ordered channels, and settle by running the same `rules.wasm` on chain.

```
browser                       hub (Zig, local disk)     4 validators (Zig)
local: camera, sprites        orders signed inputs      Streamlet, 1 s epochs
V8 runs rules.wasm: predict ─► signs 10 ticks/s ──────► shared: lobby, credits
core.wasm: verify, sign    ◄─ sends ticks and blobs     interpreter: rules.wasm
      ▲────────────── finalized headers, lobby snapshot ──────────┘
```

## State placement

| Placement | On chain | Who holds bytes | Example |
| --- | --- | --- | --- |
| `shared` | Full bytes | Every validator | Accounts, avatars, bonds, `rules.wasm` |
| `committed` | SHA-256, length, publisher | Hubs, players | Map, sprites |
| `channel` | Settled tick, state hash | Players, hub | Positions, gems, scores |
| `local` | Nothing, not even a type ID | One client | Camera, interpolation |

**Core rule: block validity reads only shared state and bytes inside the block.** A missing blob therefore cannot halt or fork the chain. Consensus guarantees the integrity of committed bytes, never their availability. A client signs its seat transaction only after it holds and hashes the map, so any honest player can supply the map at settlement.

Three checks enforce placement:

- System queries reject undeclared access at compile time.
- Transaction validation rejects writes in the wrong form.
- The state root covers the placement table.

## Engine

The state root hashes separate, domain-tagged roots:

- **Entities:** generations and free list.
- **Components:** one table per type.
- **Resources:** configuration, validator set, height.
- **Systems:** ordered schedule, access sets, module hashes.
- **Placement:** component type to placement.

Votes, forks, mempool and peers are node-local and stay outside the root.

Tables are fixed-capacity columns iterated by entity index. Bevy's archetype order depends on history, so a snapshot-restored node could visit rows differently from a replaying node. The schedule is an explicit compile-time list. One engine library builds both the native shared world and the WASM channel world.

Version 1 rehashes whole dirty tables. SHA-256 took 5 ms for 10 MiB on this Mac, so a Merkle tree earns nothing at 4,096 entities. The cost is that clients download the full lobby snapshot instead of row proofs.

## Consensus

I choose Streamlet with four fixed Ed25519 validators, tolerating one Byzantine fault. A validator votes once per epoch, for a block extending a longest notarized chain. Three notarized blocks in consecutive epochs finalize the middle one. Streamlet has one vote type, no locks and no view change. It costs two to three seconds of finality and quadratic traffic.

Validators execute a block before voting, and its header carries the resulting state root. Each vote reaches disk before the network. Consensus is a pure `step(state, event) -> actions` function, so the simulator tests production code.

## Channels

The first game is Gem Rush: two players, a 16×16 map, 256 ticks.

1. Opening a table fixes the channel ID, rules hash, map hash, hub, seats and stakes. The hub's bond must exceed its open stakes.
2. A player signs `{channel, sequence, ack_tick, ack_hash, action}`. The acknowledgment ties the input to one history.
3. The hub signs `{channel, tick, previous_hash, inputs, state_hash}`. A missing input is a no-op, so an idle player cannot stall play.
4. Clients replay each tick, then persist it locally.
5. Anyone settles by posting the log and map. Validators replay it. After ten blocks, the highest valid tick wins.

Cooperative settlement comes second: all parties sign the result, and validators check three signatures.

The interpreter accepts integer-only modules up to 64 KiB, with fixed memory and no imports. Every tick gets a fresh instance and 50,000 fuel. V8 has no fuel meter, so a player could sign a tick that the chain refuses. The browser therefore uses V8 only for prediction and the interpreter inside `core.wasm` for anything it signs.

| Full replay cost | Amount |
| --- | --- |
| 512 input signatures at 97 µs (measured) | 50 ms |
| 12.8M fuel at 100M/s (target, unmeasured) | 128 ms |
| Block fuel cap | 20M |

That allows one worst-case replay per block, so cooperative settlement must carry normal traffic.

## Hard failures

| Failure | Result |
| --- | --- |
| Hub forges an input | Signature check fails |
| Hub signs two histories or a wrong state hash | Proof on chain, bond slashed, stakes refunded |
| Hub drops or delays inputs | Unprovable; only reputation punishes it |
| Hub vanishes | Players settle from saved logs; unfinished matches refund |
| Blob missing or corrupt | Client refuses to sit; blocks continue |
| Leader proposes a bad root | No quorum; next epoch proceeds |
| Two validators stop | Chain halts without forking; channels continue; settlement windows count blocks, so none expire |
| Lobby prediction is wrong | Overlay drops; finalized state wins |

## Build order

1. **Skeleton:** one validator, one hub, two scripted players, lobby join, match, on-chain replay. One command runs it.
2. **Interpreter gate:** match V8 and reach 100M fuel/s. On a miss, cut ticks or fuel, not metering.
3. **Consensus:** four processes, simulator, crash recovery.
4. **Browser:** lobby, prediction, reconnect, settlement without the hub.
5. **Hardening:** slashing, cooperative settlement, reproducible build.

## Tests

| Claim | Independent evidence |
| --- | --- |
| Interpreter is correct | V8 runs the same random integer modules and game ticks; bytes and traps match |
| Consensus is safe | Seeded loss, delay, partition, restart and one equivocator never conflict; a control with two equivocators must conflict |
| Encoding and roots are correct | A Node verifier written from the spec, using `node:crypto` and no Zig code |
| Placement holds | Compile-fail fixtures; corrupt and missing blobs |
| Settlement is sound | Mutated, stale, forked and truncated logs |
| Browser agrees | Two headless Chrome tabs reach the validators' state hash |
| Recovery works | Kill a validator at each write point; restored root equals replayed root |
| Build reproduces | Two directories produce identical hashes |

## Limitations

- Validators are permissioned and fixed.
- Accounts are free, so Sybils can fill the lobby.
- The game seed comes from a block hash, which a leader can bias.
- Seats and hub see all channel state, so hidden-information games do not work.
- A hub colluding with a losing player can void a match by stopping.
- This proves engineering, not demand. The brief names no player or operator.

## Extensions

Add each one when a second game needs it: co-signed checkpoints for longer matches, replay split across blocks, WASM systems in the shared world, row proofs, validator rotation, and bonded blob availability.

**Next action:** approve the core rule. Changing it later changes the block format, settlement and every availability guarantee.
