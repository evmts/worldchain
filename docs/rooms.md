# Rooms

A room is a persistent game for two to eight members. The members hold the game. The chain holds the roster, the operator, a step count and one 32-byte commitment. Rooms sit beside the two-seat matches and share no table with them.

**Development accounts only.** A room moves no credits, scores or bonds, and its result is what the members signed. Validators do not replay it.

```sh
node docs/examples/grid-race.mjs          # you against three bots, in a terminal
node docs/examples/grid-race.mjs --auto   # bots play every seat
```

## What each party can do

| Party | Can | Cannot |
| --- | --- | --- |
| All members together | Record a state, close, admit, release, replace the operator, change the term | Record an older state than the chain has |
| One member | Post any proof it holds. Refuse to sign, which stops play | Change anything alone |
| Operator | Order inputs, leave one out, stop | Forge an input or a result, get past one step without every member, keep its job against the members |
| Validators | Check signatures, epochs, step counts and deadlines | See the game, judge its result |

**The cost of this design is that everyone must cooperate.** One silent member stops the room. There is no eviction and no dispute. The room keeps its last recorded state until its deadline, then disappears. The others can carry that state into a new room without the missing member.

## One step

```
member    input   signs one input over the current commitment         → operator
operator  step    orders the inputs, signs the next commitment        → all
member    ack     replays the step, signs the state it reached        → operator
operator  proof   every ack together, ready for the chain             → all
```

No step begins until every member has signed the state it starts from. An operator who tells two members different things gets no further than that one step, because neither version collects every signature. Members can replace a split operator by calling `offerTurn` and `consentTurn` on the last state they all agreed to. Sessions preserve those bytes across reloads and expose them as `view.agreedState`. A step therefore takes at least one round trip to the slowest member. Use a two-seat match for play that must hide latency.

Signing to close is one-way: that client accepts no further step. Signing a change of roster stops play until the change lands or its last valid height passes. To cancel one sooner, sign another turn that keeps the roster.

## Write a game

```js
import { Rooms, RoomClient, course, seedSigner, walletSigner } from './web/rooms.mjs';

const rooms = new Rooms(engine, chainId);
const offer = rooms.draft(finalWorld, { operator, members, content, term: 1200 });
const mine = await rooms.consent(finalWorld, offer, signer);      // each member, and the operator
submit(rooms.termsTx(offer.terms, allConsents));                  // anyone, once

const room = rooms.find(finalWorld, offer.terms);
const client = await RoomClient.start({ rooms, signer, store, send }, finalWorld, room, offer);
await client.play(input);          // a member
await client.round();              // the operator, when it wants to close the round
await client.receive(message);     // whenever bytes arrive
submit(client.checkTx());          // record the newest state everyone signed
```

- **`send(message, to)`** delivers bytes to `'operator'` or `'all'`. Messages may be lost, repeated or reordered. Call `client.resend()` on a timer. No relay ships with the hub yet, so you supply this function.
- **`store`** needs `get` and `put`. The client saves before it sends, so a crash cannot make it sign two results for one step. Two clients on one store can.
- **`signer`** is `{ key, sign(digest) }`. `walletSigner(store)` uses a wallet's access key, which needs the play scope. `seedSigner(seed)` is for tests.
- **The offer** holds the private state and its salt. Send it only to members. Someone who is leaving gets `{ terms }` alone.

Content that starts with `RACE` runs the grid race compiled into `world.wasm`. For any other content, pass `rules` with `step(state, inputs, view)` and `rebase(state, from, to)`, normally thin calls into your own Blood module. Every member runs them, and a step counts only if they reach the state the operator signed. The core still checks signatures, order and commitments, but it cannot check that your rules are deterministic. If they are not, the room stops at the first disagreement.

To change the roster:

```js
const offer = client.offerTurn(finalWorld, { members: [2, 5], operator: 5 });
// members: client.consentTurn(finalWorld, offer)      newcomers: rooms.consent(..., { resumed: true })
```

When the turn is final, `client.sync` refuses with `StaleOpen`. Start a new client from the offer.

## Nested rooms

A room can name a `parent`. Its members must all sit in the parent, and it cannot outlive it. The parent cannot close, or release someone who is still in a live child. Nesting is one level deep. A child's result does not flow into the parent by itself. The parent's members play it in as an input if they want it.

## Limits

| Limit | Value | Reason |
| --- | --- | --- |
| Members | 2 to 8 | A turn that replaces all eight and the operator still fits a 2,048-byte transaction |
| Rooms on the chain | 16, including closed ones for 61 blocks | Every unfinalized block keeps a copy of the table |
| Live rooms per account | 4 | |
| Term | 2 to 7,200 blocks for SDK openings, 1 to 7,200 on a turn | A lapsed room must not be opened again |
| State and content | 65,536 bytes | |
| Input | 64 bytes, one per member per step | |

- **Accounts are free, so 16 rooms can be filled by one person.** There is no fee or deposit to stop that. Rows free up at their deadlines.
- **Deadlines count blocks.** An idle chain makes none, so an idle room does not age and a held turn does not go stale until someone uses the chain.
- **Hash-only is not anonymous.** The chain shows who sits in a room, who operates it, and how often it is recorded. The salt hides the state. Any member can reveal it, and members see everything, including each other's inputs.
- **An access key stays pinned to its room** after it expires or is revoked. The chain can still record a checkpoint within that term. A missing or expired play grant stops the checkpoint from extending the deadline. A revoked key cannot approve new terms. The account's root can sign the next turn to replace that key. The room SDK uses the pinned key for live messages. After an explicit wallet lock, a retained wallet signer will refuse further signatures.

## Byte layout

Conventions are those of [design.md](design.md#byte-layout).

| Value | Bytes |
| --- | --- |
| Terms | chain 32, room, id 32, epoch, step, parent, operator, list of members ascending, content hash 32, commitment 32, term, valid until |
| Terms digest | `H("wc/room-terms", terms)`. For an opening this is the room id, and room, id and step are zero and epoch is 1 |
| Commitment | `H("wc/room-state", salt 32, epoch, step, state blob)`. The salt changes with every epoch |
| Checkpoint | `H("wc/room-check", id, epoch, step, commitment, last u8)` |
| Input | `H("wc/room-input", id, epoch, step, commitment, seat u8, input blob)` |
| Step | `H("wc/room-step", id, epoch, step, commitment, next commitment, list of (seat u8, input blob))` |
| Terms transaction | kind 32, or 160 if any serial is not 0. Body: terms, then (grant serial, signature) per signer |
| Checkpoint transaction | kind 33. Body: room, epoch, step, commitment, last `u8`, then a signature per member |
| Room row | id, commitment, content hash, operator key (32 each), parent, operator, epoch, step, term, deadline, status, member count, then eight of (account, key 32), zero past the last |

Signers of terms come in this order: the sitting members, then newcomers ascending, then an operator who is neither and is new. A newcomer with an access key signs `H("wc/open-access", terms digest, serial)`, as for a match. An operator who only stays in place signs nothing.

A race course is `RACE`, width `u8`, height `u8`, step limit `u16`, then a tile per cell: 0 floor, 1 wall, 2 start, 3 finish. It needs eight starts. The state is the step, then a list of (account, cell, place). Everyone moves at once. Runners who would share or swap cells stay put, and so does anyone behind them.

Rules: [chain](../src/rooms.blood) · [play](../src/rooms_play.blood) · [race](../src/rooms_race.blood) · [operations 110 to 125](../src/rooms_abi.blood) · [SDK](../web/rooms.mjs) · [tests](../test/rooms.test.mjs)
