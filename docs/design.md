# One engine, two schedules

The shared lobby advances by blocks. A match advances by signed ticks. Both use the same table storage, checked system writes, fixed-width integers and deterministic iteration. A host calls `wc_call` on a fresh WASM instance with encoded state and an input. It adopts the returned state only on success. Nothing inside WASM fetches URLs, reads the clock or asks the host for randomness.

![A match moves from the shared lobby into a channel. Players send signed inputs to the hub, verify signed ticks and submit the log for validator replay.](how-it-works.gif)

The built-in game is Gem Rush. A new game is content: a WebAssembly file of at most 512 bytes, published as a map row without touching genesis. Blood [compiles](../src/game_build.blood), [checks and interprets](../src/game_wasm.blood) it. The accepted subset has no loops, memory or trapping instructions, so its cost is known before a match and it needs no gas meter. [API.md](../API.md) describes the format and the studio. The [fixed-point 2D engine](physics.md) powers two local practice games. It is separate from the cartridge instruction set. There is no Bevy compatibility layer.

## Ordered event streams

Each world has its own ordered history. To recover state at tick `n`, start at genesis or a verified checkpoint and execute the accepted events through tick `n` with the same engine and game content.

| Stream | Starting point | What fixes the order | Derived state |
| --- | --- | --- | --- |
| [Lobby](../host/node.mjs) | Genesis | Finalized height, then transaction index. The block clock and expiry systems run first, including on empty blocks. | Identities, grants, balances, seats, scores, leases, commitments |
| [Two-seat match](../src/channel.blood) | Finalized opening and verified game bytes | Signed tick number and action pair in seat order, including idle inputs | Board, movement, pickups, scores, state root |
| [Private room](rooms.md) | Committed private state for a roster epoch | Operator steps with signed inputs and member acknowledgements, ordered by epoch and sequence | Private game state and the next commitment |
| [Physics practice](physics.md) | Game, seed and initial settings | One input per fixed simulation tick, including idle and bot commands | Positions, contacts, velocities, trigger changes, scores and render views |

The lobby orders channel openings and settlements. Independent games run concurrently. A missed or duplicated network packet does not set the order of play. A predicted input may be displayed immediately, but the [rollback engine](rollback.md) reconciles it against verified history. Frame rate controls presentation. Wall time never determines a collision.

Keep the distinction between **inputs** and **effects**. The block's event root commits to the ECS writes produced by execution. Replaying a transaction and then applying those writes again would double-count its effects. The same applies to a physics input and its scene delta. Use the delta for fast undo or rendering, or replay the input to recompute the result.

State commitments verify bytes, but cannot reconstruct missing content. Keep maps and private checkpoint bytes available to the parties that need them. Keep signing keys, durable validator vote records and unreleased local actions separately. Replaying public blocks cannot recover them.

## What is agreed

The [registry](../src/schema.blood) declares schedules, row sizes, allowed writes, spawn permissions and placement. The [engine](../src/ecs.blood) checks writes at the table boundary. Entity lifetime and canonical order are part of the encoded world. A system cannot write a renderer field into a block.

| Placement | Examples | Agreement and delivery |
| --- | --- | --- |
| Shared | Clock, supply, identity, nonce, position, score, wallet, seat, bond, hub record, access key, lease, [room](rooms.md) | Full rows are replicated. A frame advances the clock, expires leases and runs transactions in block order. |
| Committed | Map, avatar | A 40-byte row binds length, publisher and digest. Clients verify delivered bytes. An avatar can disappear without affecting execution. |
| Channel | Tick, quota, seed, tiles, pawns, purses, gems | Participants keep these tables locally. Signed heads commit to match state. Validators reconstruct it during settlement. |
| Local | Camera, overlays, sprites, easing, input sampling | Type declarations are known. Values have no consensus encoding. |

Each world combines seven roots in order — entities, components, resources, content, leases, systems and placement. The block header also commits to the event log. An indexer can replay writes without running gameplay and compare the reconstructed root. The [reference tests](../test/engine.test.mjs) use a separately encoded registry and Node's cryptography.

**Availability is separate from integrity.** The operator supplies content by hash. Opening requires players to check the map. A settlement or a replay proof carries its own witness, a 68-byte map or a game of at most 512 bytes, so validators never fetch a missing URL. This reveals it in historical block data. The chain retains its commitment in world state. The hub keeps a disk copy of blobs and clients verify the content hash before use. Avatar bytes stay outside the chain. Treat the channel as a way to avoid per-tick consensus. It offers no privacy guarantee.

## From a lobby to a match and back

1. The client applies a pending lobby action immediately over the verified state. A player can see a walk before a block includes it. A new authoritative state replaces the base and remaining pending inputs are replayed.
2. A hub pairs two seats. Both seats and the hub sign the chain, hub, participants, per-player opening counters, map identity, digest and validity height. A single transaction locks both seats. Play starts after finality.
3. A player signs at most one move per verified head. The browser predicts movement while the hub orders actions. The default is one tick per 100 ms. A signed move can arrive up to seven ticks late. Its base must advance strictly. Missing moves are idle.
4. The hub signs the previous head, tick, two encoded actions and resulting match root. Players verify signed ticks, re-execute them, reconcile the prediction and keep settlement evidence. A later signature over a head attests to its prefix. The remaining action receipts are bounded by eight per seat plus the hub's terminal signature.
5. Any holder of a valid finished transcript can settle directly with validators. They verify the map and signatures, replay all 64 ticks in Blood, update scores and release both seats. An incomplete transcript cannot claim the win. Without settlement, the seats unlock at opening height + 120. This is a block deadline and stops advancing if the chain stalls.
6. Evidence is admissible strictly before that same deadline, including after settlement. Conflicting signed histories or a provably invalid signed transition can penalize a hub. An already settled score is retained. A player must preserve evidence and monitor the chain. The browser does not provide an always-on watchtower.

![Two browser views of the same channel. Each browser draws its own player in blue.](two-views.gif)

In this earlier recording at tick 33, [Nova’s desktop](desktop.png) and [Rio’s phone layout](mobile.png) both show a 7–6 match. Their lobby points are still zero. In the [settled lobby](settled.png), the final 18–11 score appears in the shared players table. The board frames and scores in the animations come from the same two automated browser sessions. The score overlays and protocol diagram are illustrations.

## Multi-party rooms

[Rooms](rooms.md) use unanimous checkpoints. Their roster, operator, deadline, sequence and salted commitment are shared. Each member keeps the bytes behind that commitment. Validators check signatures, sequence and membership. They never replay the private game, so a room cannot change public scores or move balances. Withholding a signature can stop the game.

## Consensus and recovery

The demo has a fixed set of four keys and runs [Simplex](simplex.md), ported from Commonware to Blood. Each view has one leader. Three of the four validators must vote to notarize its block, and three must vote again to finalize it. If the view stalls, three votes nullify it and the next leader takes over. No honest validator votes both to finalize and to nullify one view, so a later block cannot skip a final one. Leaders propose at most one block per interval, 2 s in the demo, and a block can become final in the interval that proposes it. The browser and hub run the same node as observers and replay certificates. Finality is distinct from prediction and notarization.

A validator persists its voting state before publishing messages. The engine rejects a transition if credits in wallets and bonds differ from the supply or a hub no longer covers its reserved stake. [Recovery](../host/node.mjs) checks the saved identity, snapshot checksum, chain and finalized journal, and completes a torn append when it has the corresponding certificates. Conflicting durable histories require intervention. Treat the filesystem and clock as trusted. A checksum cannot detect deliberate rollback of the entire directory.

The target fault assumption is at most one Byzantine validator. Safety does not depend on clocks. Tests cover selected partitions, reordering, crashes and leader faults. **There is no unconditional liveness guarantee.** Predictable leaders, delayed messages or a full store of unfinalized blocks can stop progress. Two unavailable validators prevent a quorum. Two equivocators can split the chain, which the negative control demonstrates. No dynamic validator set or external settlement network rescues it. [The consensus notes](simplex.md#limits) list the limits and the differences from Commonware.

## Hub trust and pricing

The hub sees inputs, controls tick order, distributes content and can delay, omit or stop play. An absent packet cannot identify who dropped it. A reload can restore a saved signed opening or match. A player waiting in the unsigned matchmaking queue must join that queue again. An offer lasts 15 seconds. If one player does not sign in time, the hub queues the other again and reports the expiry. The client that missed it asks again, until three offers have run out. A burst of uploads can evict an uncommitted avatar before publication. The protocol records expiries without slashing for them. This avoids automatically blaming the hub for a network outage. Invalid player receipts alone do not prove who altered them.

The local hub starts with 1,000 play credits and bonds 500. Each live or settled lease reserves 100 until its evidence deadline. A proven fault transfers 50 to each player once. Thus even a quick settlement occupies capacity until the deadline. With the default bond the hub can have five unexpired, unfaulted leases at a time.

For real pricing, let G be the operator's incremental gain from cheating once, p the probability of detection and enforcement, B the economic loss on a proven fault, and F the discounted future margin lost when customers leave. Honest operation is preferable under the simple model when **G < p × (B + F)**. Use margin after operating costs, estimate detection separately for each abuse, and discount F if operators can cheaply change identities. For unprovable censorship the effective B may be zero. No price alone guarantees fairness. The demo records settled, faulted and expired counts. It has no money, fee market, withdrawals or measured model for reputation.

## Operational boundaries

- Loopback only. The transport lacks TLS, authenticated peers and public rate limiting. Use a single writer per data directory and a single active tab per player.
- The page trusts the initially served JavaScript and first genesis. It pins the chain ID in IndexedDB and checks the WASM digest before compiling. An independent `#chain=<hex>` pins the expected ID for that visit. A malicious origin could replace the verifier itself. The [wallet](wallet.md) wraps the player root key using a passkey. Only disposable `#auto` identities use plaintext seeds in session storage.
- There are 256 player slots, 64 map slots, up to 64 transactions and 8,192 transaction bytes per block, and a 2,048-byte transaction limit. Accounts are free. The engine copies and hashes tables, replays whole matches at settlement, and new followers start from genesis by default. [Optional checkpoint sync](mobile.md) trusts the quorum for earlier execution. Server journals grow with history.
- One code artifact simplifies parity and shares compiler bugs across all roles. [Blood's upstream warning](https://github.com/anomalyco/blood/blob/v0.0.19/README.md) applies. Use no valuable assets or reused keys.

## Byte layout

Integers are little-endian `u32` unless noted. `blob` is a length and its bytes, `list` is a count
and its items. `H(domain, body)` is SHA-256 of the domain, a zero byte and the body. Every
signature covers one such digest.

| Value | Bytes |
| --- | --- |
| Chain id | `H("wc/genesis", genesis)` |
| Genesis | name blob, artifact 32, registry 32, consensus version, block interval ms, list of validator keys, list of (key 32, name 16, credits) |
| World | next entity, list of live entities, then each table in type order |
| Table | type `u16`, list of (entity, row), a row's size comes from the registry |
| State root | `H("wc/state", ...)` over the seven roots in the order given above |
| Component, resource, content and lease roots | `H(d, ...)` over each table's `H("wc/table", table)`, where `d` is `wc/components`, `wc/resources`, `wc/content` or `wc/leases` |
| Content hash | `H("wc/bytes", bytes)` |
| Block header | chain 32, height, view, parent 32, proposer `u8`, state 32, events 32 |
| Block hash | `H("wc/block", header + H("wc/txs", list of tx blobs))` |
| Vote | see [consensus bytes](simplex.md#bytes) |
| Transaction | kind `u8`, key 32, nonce, body blob, signature 64 over `H("wc/tx", chain, kind, key, nonce, body)` |
| Opening | chain 32, hub, seats 2x, games 2x, map, map hash 32, valid until, its id is `H("wc/open", opening)` |
| Action | `H("wc/input", id, base tick, head before base, action u8)` |
| Map content | `GEM1` and 64 tiles, or a cartridge as described in [API.md](../API.md) |
| Tick | `H("wc/tick", id, tick, previous head, code u8 2x, match root)`, a code is `action + 8 * lag` |

Access keys add transaction kinds 16 and 17 and a flag of 128 for their own signatures. See
[their layout](wallet.md#bytes).

The first head of a match is its id. Settlements and fault proofs are encoded in
`../src/channel.blood`.
