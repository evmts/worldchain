# Worldchain: Blood-only plan

Build one capability-free Blood package, compile it to one `world.wasm`, and run those exact bytes in validators, hubs and browsers.

## Decisions

| Area | Choice | Source | Cost |
| --- | --- | --- | --- |
| Execution | V8 runs the genesis-pinned WASM everywhere | astra | V8 is consensus-critical and unmetered; new games need a new genesis |
| Consensus | Four-validator Streamlet as a pure step function | opus | Slower finality than one signer |
| State | Separate roots, write masks, channel locks, event root | neon | Whole tables rehash every block |
| Game | Gem Rush: 8×8, two seats, 64 hub ticks | opus, neon | Hub can censor inputs |
| Hub incentives | Public record and valueless bond | all | No stakes or challenge window |

This drops Zig comptime, the metered interpreter and cooperative settlement.

## Boundary

Blood modules: `codec`, `ecs`, `placement`, `rules`, `channel`, `chain`, `consensus`, `abi`. Exports take bytes and return canonical bytes or an error code. Each call gets a fresh instance. Floats, recursion and unbounded loops are forbidden.

JavaScript handles disk, sockets, timers, canvas and signing. Blood encodes every signed message, verifies every signature and makes every hub decision.

## State

| Placement | On chain | Example |
| --- | --- | --- |
| `shared` | Full bytes | Lobby, scores, locks, bonds |
| `committed` | Kind, length, hash | Maps, avatars |
| `channel` | Lock, then result | Match positions, gems |
| `local` | Nothing; no codec | Camera, predictions |

A registry records each type's placement, size cap and writer systems. Genesis pins its hash, and every write checks it. Entities, components, resources, systems and placement have separate roots. Systems run in one explicit order.

**Block validity reads only shared state and bytes inside the block.**

## Match

1. Both seats and the hub sign `open` after verifying the map. The chain locks both seats.
2. Players sign inputs that acknowledge the previous tick hash. The hub signs hash-chained ticks; a missing input is a no-op.
3. Browsers predict locally, then replay each hub tick. A mismatch freezes play.
4. Anyone submits the map and full log. Validators replay it; the first valid settlement wins.
5. At the deadline, an unsettled match cancels, unlocks both seats and counts against the hub. Two conflicting signed ticks burn its bond.

## Build order and gates

| Step | Must pass |
| --- | --- |
| 0. Toolchain | SHA-256 and Ed25519 in Blood WASM match `node:crypto` and RFC vectors |
| 1. ECS, rules | Native equals WASM; JavaScript game model agrees; misplaced writes fail |
| 2. One validator | Node verifier recomputes every root; restart reproduces them |
| 3. Channel, hub | Full match settles; tampered logs fail; settlement works without the hub |
| 4. Four validators | Safe under loss, partition, crash and one equivocator; two equivocators must break it |
| 5. Browser | Two Chrome contexts play, reload and match the validators' result |
| 6. Release | Two clean builds have identical hashes; one command runs the demo |

Step 0 comes first because the probe proves only integer exports. If Blood lacks usable Ed25519, write the verifier in Blood. If settlement replay exceeds 250 ms, cut to 32 ticks.

## Limits

- Safety tolerates one Byzantine validator; two stopped validators halt the chain.
- A hub can censor inputs without proof, or stop a match to deny a win. We assume reputation and revenue deter both.
- Missing avatars use a default tile. Nothing guarantees external bytes stay available.
- Cryptography is pre-alpha and unaudited. Use no real assets.

**Next action:** run step 0 and record signature-verification time.
