# Rollback and the signed channel

The client has two clocks. The hub advances a signed session. A local timer advances a separate copy of the game between packets. The local clock starts with the match and stops on completion, freeze or client shutdown.

| Client field | Meaning |
| --- | --- |
| `match.view` | Latest verified state. Settlement, disputes and signing use this history. |
| `match.shown` | State for rendering, up to eight ticks ahead. |
| `match.sent` | Signed actions still eligible to land in a hub tick. |
| `match.rollback` | Live counters. Closing a match copies these into `last.rollback`. |

## What happens on a late tick

Blood keeps a bounded rolling set of checkpoints. The oldest holds the verified world. Each later checkpoint holds both predicted inputs and the resulting ECS world. Both confirmed and speculative steps call `world.rules.step`.

The predictor repeats the other seat's last confirmed action. It applies signed and queued local actions in order, then assumes neutral local input. A newly sampled input can replace a predicted idle step. Identical key repeats in the same sample coalesce. A full queue rejects the newest input.

The client first verifies a received tick through the ordinary channel session. This checks head, signatures, ordering and state root. If the action pair agrees with the prediction, the checkpoint slides forward. If either action differs, Blood restores the preceding checkpoint, applies the verified actions, checks the root, and replays outstanding inputs to the previous displayed tick. This happens even when two different inputs would both hit a wall. Prediction never changes the signed transcript.

For example, at confirmed tick 10 with a displayed tick of 16, a correction to input pair 10 restores tick 10 and recomputes six transitions. The confirmed tick becomes 11. The displayed tick stays 16. A peer that stops sending updates can exhaust the available prediction window. The player then waits for a verified tick.

## Signed moves

A player can sign once per verified head. Additional moves wait as unsigned drafts. A synchronous signer or a wallet returning a promise receives the captured session, seat and action. Blood applies the hub's signature checks to the response using the original head. A move can still land up to seven ticks later. A stale response is discarded. Closing the channel cancels unresolved signing work.

The client saves a signed move before publishing it, sends moves in base order, and resends surviving signatures after reconnect. A storage failure freezes play. A reloaded checkpoint is checksummed and bound to its session head and seat. The local store is trusted against deliberate rollback. Use one writer per player.

## Inspect and reproduce

```js
client.configureRollback({ window: 6, tickMs: 100, delayMs: 260, dropEvery: 4 })
const frames = client.timeline()
const preview = client.scrub(3)
client.configureRollback({ delayMs: 0, dropEvery: 0 })
```

The window accepts 1–8 ticks, the local period accepts 1–1000 ms, and simulated delay accepts 0–5000 ms. Every Nth live tick can be dropped for N from 1 to 1000. Zero disables drops. These settings affect the local live stream. Fetching missed signed ticks stays available to recover gaps, including a dropped final packet. Changing the prediction window leaves the channel's signed lag bound unchanged.

The timeline contains zero-based input ticks, seat actions `a` and `b`, and a `confirmed` flag. Scrub from zero through the displayed tick. Earlier frames replay the verified log, and recent frames read retained checkpoints. Scrubbing returns a detached view and never moves either clock.

| Counters | What they measure |
| --- | --- |
| `confirmed`, `predicted`, `lead`, `window` | Both clocks, their difference and the configured bound |
| `rollbacks`, `replayed` | Disagreeing signed ticks and transitions re-executed to restore the displayed horizon |
| `lastDepth`, `maxDepth` | Most recent and deepest correction |
| `queued`, `inFlight` | Unsigned drafts and signed outstanding actions |
| `dropped`, `networkDropped` | Local inputs discarded and simulated packets dropped |
| `stalls` | Clock advances blocked at the prediction limit or game end while awaiting confirmation |

Run `blood test src/rollback_tests.blood --engine native`, rebuild the WASM module, then run `node --test test/rollback.test.mjs`. The latter compares both seats with independent simulation, checks exact settlement bytes and exercises real HTTP delivery and asynchronous non-exportable signing on loopback port 7510.
