# Worldchain

A small independent chain that runs as one ECS game engine. A block is a frame, a transaction is
a system, and a match is a second world on the same engine. All rules, validation, consensus and
hub decisions are Anomaly Blood 0.0.19, compiled to one import-free `world.wasm`. Validators,
hubs and browsers run those exact bytes.

**Use no real assets.** Blood marks its cryptography pre-alpha and unaudited. Credits are worthless.

## Run it

```sh
./test.sh            # every check, about 35 seconds
node host/demo.mjs   # four validators and a hub at http://127.0.0.1:7100
```

Open the page in two browser profiles, join in each, and choose **Find match** in both. To watch
it play itself, open `/#auto=ann` in one and `/#auto=bob` in the other. The page exposes its
client as `globalThis.worldchain` and its phase as `document.body.dataset.phase`.

| Command | Does |
| --- | --- |
| `./build.sh` | Builds `world.wasm` and prints its SHA-256 |
| `./build.sh --verify` | Builds twice from clean copies and compares digests |
| `node test/bench.mjs` | Prints the costs quoted below |

Both scripts source `~/worldchain-panel/env`; set `WORLDCHAIN_ENV` to use another file. You need
Node 26 and nothing from npm. Genesis pins the artifact, so after changing `src/` start the demo
with a new data directory: `node host/demo.mjs data2`.

## How it fits together

```
 browser                      hub                        4 validators
 +------------------+  ticks  +------------------+  msg  +------------------+
 | world.wasm       |<--------| world.wasm       |<----->| world.wasm       |
 |  follows chain   |  acts   |  follows chain   |       |  votes, executes |
 |  predicts, signs |-------->|  orders actions  |       |  replays matches |
 +------------------+         +------------------+       +------------------+
         |        blocks, settlements and fault proofs            ^
         +--------------------------------------------------------+
                      works when the hub is down
```

A host calls `wc_call(op, input, output)` in a fresh instance every time. A trap or a refusal
therefore leaves no state behind. JavaScript owns disk, sockets, timers and canvas.

## State placement

`src/schema.blood` declares each type's placement and each system's writes. Genesis pins the hash
of that registry. `World.put` checks both on every write, and genesis refuses a schema whose
systems could write a misplaced type.

| Placement | On chain | Types |
| --- | --- | --- |
| `shared` | Full bytes | clock, supply, identity, nonce, position, score, wallet, seat, bond, record, lease |
| `committed` | Length, publisher, hash | map, avatar |
| `channel` | Nothing until settlement replays it | tick, quota, seed, tiles, pawn, purse, gem |
| `local` | Nothing; no codec exists | camera, overlay, sprite |

The state root combines seven roots: entities, components, resources, content, leases, systems
and placement. Each block also commits its event log. Every write emits an event, so an indexer
can rebuild the tables from events alone and check the result against the state root.

Block validity reads only the parent state and bytes inside the block. A missing map or avatar
can never stall consensus.

## A match

Gem Rush: two seats, an 8x8 map, 64 ticks, most gems wins.

1. The hub pairs two waiting players. Each checks the opening against its own copy of the chain
   and the map against its hash, then signs. The chain locks both seats in one transaction.
2. A player signs each action over the latest head it verified, and sees the result at once. The
   hub closes a tick every 100 ms and signs a head that commits to the whole history.
3. Each client verifies and replays every tick, then rebases its unconfirmed actions on top.
4. Anyone can post the log. Validators check the map hash, replay all 64 ticks, check the
   signatures, record the score and unlock the seats.
5. If nobody settles within 120 blocks, both seats unlock and the hub's record shows an expiry.

A late action may land up to 7 ticks after the head it was signed over, and only once. The hash
chain lets settlement check only the signatures that no later one covers: usually 3, at most 17.

**Hub incentives.** We assume that hubs value their reputation and future revenue. The chain helps
by recording settled, expired and faulty matches, and by requiring 100 bonded credits per lease.
A hub that signs two histories, or a tick the rules did not produce, pays that stake to the two
seats. The proof works until the lease's deadline, even after settlement.

## Consensus

Streamlet, as a pure function from a node and a message to a node and actions. Four fixed
validators take turns leading; three votes notarize a block; three notarized blocks in
consecutive epochs finalize the first two. A validator saves its state before it sends a vote.
Browsers and hubs run the same node without voting, so they verify every block themselves. The
chain stops producing blocks when no transaction or lease is waiting.

## What the tests show

| Claim | Evidence |
| --- | --- |
| Native Blood, WASM and an independent model agree | Golden trace; 60 random matches compared tick by tick |
| Hashes, roots, votes and signatures match the layout below | `test/ref.mjs` recomputes them with `node:crypto` |
| Placement is enforced | Undeclared, misplaced, wrong-size and ownerless writes fail in `src/ecs_tests.blood` |
| One faulty validator cannot split or stop the chain | 15 seeds of loss, duplication, reordering and crashes; 6 of moving partitions; 8 of equivocation |
| The safety checker can fail | Two equivocating validators do split the chain, and the test sees it |
| A crash at any write recovers | The node is killed at every write point and compared with a clean run |
| Bad bytes change nothing | 2,000 mutated blocks refused; truncated, unsorted and padded worlds refused |
| Players do not need the hub to settle | The hub process is killed after the last tick |
| Lying costs the hub; honest hubs cannot be framed | `test/fraud.test.mjs`, `test/net-fraud.test.mjs` |
| The page's code plays a match | `web/ui.mjs` runs unchanged against a stub DOM |

Costs on an Apple silicon Mac, one call each, from `test/bench.mjs`:

| Operation | Median |
| --- | --- |
| Verify one Ed25519 signature | 0.25 ms |
| Seat verifies and replays a tick | 1.3 ms |
| Validator replays and admits a settlement (513 bytes) | 1.7 ms |
| All roots of a full lobby (256 players, 26 KB) | 0.4 ms |
| Durable write (macOS `fsync`) | 9 ms |

## Limits

- **No real browser has run this yet.** The stub DOM proves wiring, not rendering, IndexedDB or
  cross-origin behavior.
- **Validators are fixed and permissioned.** Two stopped validators halt the chain, and two
  dishonest ones can split it. Clocks must agree to well within one epoch (500 ms).
- **A hub can cheat in ways nobody can prove.** It can ignore or delay a player's actions, see
  both players' actions before it closes a tick, or stop a match to deny a win. A proven fault
  pays the seats but does not undo a settled score.
- **V8 is consensus-critical and unmetered.** Code uses integers and bounded loops only. Nothing
  measures gas, and nobody can upload a game: a new game is a new genesis.
- **Accounts are free.** Anyone can fill the 256 player slots or 64 map slots. There are no fees,
  and a bond cannot be withdrawn.
- **State does not scale.** Every block copies and hashes whole tables. There are no Merkle proofs
  and no snapshots, so a new follower replays from genesis.
- **External bytes may disappear.** The hub keeps avatars in memory. A client that cannot verify
  one draws a plain tile.
- **Keys are basic.** The browser keeps its seed unencrypted in IndexedDB. Blood signs inside
  WASM, with no claim of constant time.
- **The network layer is for loopback.** It has no TLS, peer authentication or rate limits.

## Code

| Path | Role |
| --- | --- |
| `src/codec.blood`, `src/ecs.blood` | Bytes, hashes, the engine |
| `src/schema.blood`, `src/rules.blood` | Types, systems and placements; Gem Rush |
| `src/channel.blood` | Openings, ticks, settlements, fault proofs |
| `src/chain.blood`, `src/consensus.blood` | Transactions and blocks; Streamlet |
| `src/abi.blood` | The one export |
| `web/` | Bindings, client and page, shared with Node |
| `host/` | Validator, hub, journal and demo processes |

## Byte layout

Integers are little-endian `u32` unless noted. `blob` is a length and its bytes; `list` is a count
and its items. `H(domain, body)` is SHA-256 of the domain, a zero byte and the body. Every
signature covers one such digest.

| Value | Bytes |
| --- | --- |
| Chain id | `H("wc/genesis", genesis)` |
| Genesis | name blob, artifact 32, registry 32, epoch ms, list of validator keys, list of (key 32, name 16, credits) |
| World | next entity, list of live entities, then each table in type order |
| Table | type `u16`, list of (entity, row); a row's size comes from the registry |
| State root | `H("wc/state", ...)` over the seven roots in the order given above |
| Component, resource, content and lease roots | `H(d, ...)` over each table's `H("wc/table", table)`, where `d` is `wc/components`, `wc/resources`, `wc/content` or `wc/leases` |
| Content hash | `H("wc/bytes", bytes)` |
| Block header | chain 32, height, epoch, parent 32, proposer `u8`, state 32, events 32 |
| Block hash | `H("wc/block", header + H("wc/txs", list of tx blobs))` |
| Vote | `H("wc/vote", chain, epoch, block hash)` |
| Transaction | kind `u8`, key 32, nonce, body blob, signature 64 over `H("wc/tx", chain, kind, key, nonce, body)` |
| Opening | chain 32, hub, seats 2x, games 2x, map, map hash 32, valid until; its id is `H("wc/open", opening)` |
| Action | `H("wc/input", id, base tick, head before base, action u8)` |
| Tick | `H("wc/tick", id, tick, previous head, code u8 2x, match root)`; a code is `action + 8 * lag` |

The first head of a match is its id. Settlements and fault proofs are encoded in
`src/channel.blood`.
