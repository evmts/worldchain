# Game cartridges

A game is one immutable WebAssembly file of at most 512 bytes. It holds a name, a version, an 8x8 board and one compiled function that computes a tick. Publishing a game is an ordinary map transaction. It changes neither `world.wasm` nor genesis.

```
spec ──build──▶ game.wasm ──publish──▶ MAP row (length, hash) ──open, play, settle──▶ score
      (Blood)     ≤ 512 B    (existing tx)                       (existing channel protocol)
```

Blood compiles the game, checks the file and interprets it. No host ever hands a cartridge to its own WebAssembly engine. Browsers, hubs and validators run the same interpreter inside `world.wasm`.

The 68-byte `GEM1` maps still work and still run the original rules.

## Use a game on a hub

Pass the cartridge wherever the hub takes `map`. Nothing else changes.

```js
import { build } from './web/studio.mjs';
new Hub({ engine, genesis, seed, dir, peers, map: build(engine, spec) });
```

For the process host, write the bytes to the file named by `map` in `hub.json`. Any player can publish a game with the existing map transaction: `engine.signTx(seed, chain, Tx.PUBLISH, nonce, publishBody(engine, 0, bytes))`. The bytes must also reach the hub's content store.

The hub serves browser modules from a list in `host/hub.mjs`. Add `studio` to that list to load `/studio.mjs` in the page.

## `web/studio.mjs`

Every function takes the `Engine` first, is synchronous and keeps no state. A refused request throws `Refused`, as the other bindings do.

| Function | Returns |
| --- | --- |
| `templates(engine)` | `Uint8Array[]`, ready to publish |
| `describe(engine, bytes)` | The description below. Accepts cartridges and `GEM1` maps. Throws `BadMap` for anything else |
| `build(engine, spec)` | The cartridge as a `Uint8Array`. Throws `BadMap` if the spec is invalid |
| `check(engine, spec)` | `Problem[]`. Call it to explain why `build` refused |
| `practice(engine, bytes, pairs, seed = 0)` | The same object as `Engine.sessionView`, after `pairs.length` ticks. `pairs` is `[[a, b], ...]`, at most 64 |
| `trace(engine, bytes, pairs, seed = 0)` | One frame per tick, starting with tick 0, for an inspector and a scrubber |
| `suggest(engine, bytes, pairs, seat, seed = 0)` | An action 0 to 4 for that seat. A practice opponent for any game |
| `open(engine, bytes)` | A new editor draft from a cartridge or a `GEM1` map. Throws `BadContent` if `describe` gives no spec for the cartridge |
| `edit(engine, draft, command)` | The next draft |
| `inspect(engine, draft)` | What the editor shows |

### Spec

`build`, `check`, `describe(...).spec` and `inspect(...).spec` share this shape. Only `name` and `tiles` are required. `build` and `check` throw a `RangeError` for any other field, so a misspelled rule cannot fall back to its default.

| Field | Values | Default | Meaning |
| --- | --- | --- | --- |
| `name` | 1 to 16 printable ASCII characters | | No space at either end |
| `version` | 1 to 65535 | 1 | Chosen by the author |
| `tiles` | 64 numbers, row by row | | 0 floor, 1 wall, 2 and 3 the two starts, 4 a mark |
| `motion` | `walk`, `slide`, `wrap` | `walk` | One step. Slide to the next wall, edge or mark. One step, and edges join |
| `meet` | `block`, `pass`, `chase` | `block` | Pawns cannot share or swap cells. Pawns ignore each other. One seat hunts the other |
| `marks` | `collect`, `hold`, `contest` | `collect` | Take a mark once. Score each tick on a mark. As hold, but nobody scores while both stand on marks |
| `refill` | boolean | `true` for `collect` | A taken mark reappears on a free cell |
| `points` | 1 to 5 | 1 | Value of a mark |
| `rival` | boolean | `false` | Marks pay the opponent, so they are traps |
| `caught` | 1 to 5 | 3 for `chase` | Points for a catch. Both pawns then return to their starts. Seat 0 hunts for ticks 0 to 31, seat 1 for the rest |
| `finale` | 0 to 32 | 0 | Marks count double for this many last ticks |
| `target` | 0 to 99 | 0 | The board freezes once a seat has this score. Without one, or with 0, the most points win |

A board has one start per seat and at most 16 marks. It needs a mark unless `meet` is `chase`. `refill` needs `collect`, and `caught` needs `chase`. A match always has 64 ticks, and the higher score wins.

### Description

```js
{
  name, version, tiles,      // tiles is an Array of 64 numbers, 0..4
  kind,                      // 'classic' for GEM1, 'cartridge' for WASM
  spec,                      // the full spec, or null when no studio spec produced this file
  rules,                     // string[], sentences to show a player before a match
  digest,                    // Uint8Array(32), the content hash the chain stores
  size,                      // bytes
  cost,                      // most instructions one tick can run
}
```

A file that carries a spec is admitted only if compiling that spec gives exactly the same bytes. The rules a player reads therefore match the rules that run.

### Editor

A draft is an opaque `Uint8Array`, so it can go straight into IndexedDB. `edit` never changes its input.

```js
let draft = open(engine, templates(engine)[0]);
draft = edit(engine, draft, { paint: 4, cells: [27, 28] }); // one undo step
draft = edit(engine, draft, { set: 'motion', to: 'slide' });
draft = edit(engine, draft, { name: 'My Game' });           // also { version: 2 }
draft = edit(engine, draft, { mirror: true });              // turn the top half onto the bottom half
draft = edit(engine, draft, { undo: true });                // also { redo: true }
const { spec, bytes, digest, problems, undo, redo } = inspect(engine, draft);
```

- During a drag, call `edit` from the draft at pointer-down with all cells so far. Keep the last result at pointer-up. The stroke is then one undo step.
- Painting a start moves it. Any other stroke skips the cells that hold a start.
- An edit that changes nothing returns an equal draft and adds no undo step.
- Changing `meet` or `marks` also sets `caught` and `refill` to values that fit.
- `bytes` and `digest` are `null` while a fatal problem exists. `undo` and `redo` count the available steps. The editor keeps 64.
- A `Problem` is `{ fatal, cell, text }`. `cell` is a tile index or `null`. Unreachable marks and unequal distances are warnings.

### Practice and scrubbing

Keep `pairs` in the page. Rewind with `pairs.slice(0, n)`, then push other moves to branch. The same game, seed and moves always give the same states.

```js
{ tick, actions, pawns, gems, root, changes } // one frame; changes lists { system, table, entity, data }
```

For a practice opponent, push `[mine, suggest(engine, bytes, pairs, 1)]` each tick. It works by running the game's own rules, so it plays any cartridge.

`changes` is the engine's event log for that tick. `data` is the new row, or `null` for a removal. `table` is `entity` for births and deaths.

## The file

A cartridge is a valid WebAssembly module, so `new WebAssembly.Module(bytes)` accepts it. Tests use that to compare Blood with another engine. A tool other than the studio can write one if it follows this format. Every integer uses its shortest LEB128 form and the sections come in this order.

| Section | Content |
| --- | --- |
| Custom `wc` | version `u16`, name length `u8` and name, walls `u64`, marks `u64`, start of seat 0 `u8`, start of seat 1 `u8`, then the packed options (4 bytes) or nothing |
| Type, function | At most 8 functions |
| Export | Exactly one, `step`, which is the last function |
| Code | `i32` and `i64` arithmetic, comparisons, locals, `select`, `drop`, `if`, `return` directly before the end of a block, and calls to earlier functions |

```
step(tick, a, b, p, q, s, t: i32, walls, marks, rnd: i64) -> (p, q, s, t: i32, marks: i64)
```

`a` and `b` are the two actions, `p` and `q` the cells of the pawns, `s` and `t` the scores. A cell is `y * 8 + x`. A board is an `i64` with one bit per cell. `rnd` is the first 8 bytes of `H("wc/cart", channel id, tick)`, so both players can predict it.

There is no memory, loop, backward branch, division, float, import or start function. An admitted cartridge therefore always finishes and never traps. A tick runs at most 4,096 instructions, counted before the game starts. The runtime then wraps cells to 0 to 63, caps scores at 999 and removes marks from walls. A bad game can be dull or unfair, but it cannot stop a match.

A file without options has rules the studio cannot describe. `describe` returns `spec: null`. Show players that before they join.

## Limits

- A game has two seats, an 8x8 board, 64 ticks and the five actions of the network protocol. It keeps no state besides the pawns, scores and marks.
- The chain checks the length of a published game, and nobody can publish one of 69 to 79 bytes. Players, the hub and validators check the bytes. A published file that is not a game takes a map slot, and there are 64.
- Points from different games land in one lobby total. A game may award up to 999, so compare wins rather than points.
- Names are not unique or reserved. Identify a game by its digest.
