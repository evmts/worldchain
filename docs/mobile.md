# Mobile verification is a release requirement

**Status: awaiting physical phone measurements.** A successful desktop build or an emulated viewport cannot qualify a phone. A mobile release requires the automated suite and a device report for the same engine, browser files and host files. The development network still binds only to loopback.

## What a phone does

A fresh browser verifies the pinned engine against genesis, starts an observer, verifies Simplex certificates and executes the ordered lobby transactions. It checks state and event roots locally. It keeps the latest node state in IndexedDB instead of a growing journal. A reload continues from that state. The host archive retains blocks for new followers and preserves validator vote state across restarts. An observer neither votes nor serves historical blocks.

The lobby validates settlements for public rewards. Private rooms can already use unanimous signed commitments. Replacing public replay with signatures alone would let colluding players invent points. Only participants run live gameplay. A spectator can replay a match voluntarily.

### Sync choices

- **Genesis is the default.** Replay every finalized block. Archive replies target 256 blocks or 256 KiB and finish the current finality batch. Catch-up cost grows with the history.
- **Checkpoint is optional.** On Network, choose **Start from a signed checkpoint**, enter a trusted hub and independently obtained chain ID, then confirm on the new site. A new client may request `GET /checkpoint` (up to 4 MiB). [Blood](../src/consensus.blood) verifies the chain, block, proposer, finalization votes, height, world commitment and invariants. It builds a fresh observer and executes the tail normally. The network panel shows the starting height across reloads.
- Checkpoint users rely on the genesis validator quorum for execution before that height. The certificate cannot prove freshness. A client with saved state resumes locally. It never swaps its history or pending evidence for a peer's checkpoint. A missing checkpoint (404), server failure (5xx), timeout or unreachable hub falls back to genesis. An oversized response (413) or invalid checkpoint bytes stop setup. Validators cannot start from this path.

Use one active tab per identity. An idle hidden tab closes the stream and pauses probes. During a match or an unresolved dispute the client keeps following until it can safely pause. A mobile OS can still suspend the browser, so leaving during a match can miss a deadline. On wake it requests the missing journal pages immediately. The hub can delay delivery, and a connected client checks peers periodically.

The origin serves the verifier itself. Use a trusted copy. The lab network has no public transport or open validator membership. A local administrator can replace IndexedDB. Hashes verify content that is available and cannot bring missing bytes back.

### Limits and timing

| Control | v3 |
| --- | --- |
| Default genesis interval | 2,000 ms. A local test network can override this at creation. |
| Block | 8,192 bytes of signed transactions, excluding framing and certificates. At most 64 transactions, each at most 2,048 bytes. |
| Packing | An eligible transaction that cannot fit ends the block. Later transactions wait. Pool revalidation includes the deferred suffix. |
| Production | Fully idle validators stop proposing. Open rooms, leases, finality work and consensus housekeeping can still require blocks. |
| Time | The deterministic block clock drives expiry. A 120-block lease takes about four minutes at full pace. Validator clocks only affect pacing. |
| Linear memory | 64 MiB per engine instance. Process memory is measured separately. |

Continuously full blocks alone carry 353,894,400 bytes per day. The background budget applies during sleep. It cannot bound continuous foreground verification at arbitrary load. Catch-up still consumes data on resume. A 30-second full replay of an unbounded chain cannot be promised.

## Desktop measurements

One macOS arm64 run on 2026-12-23 with Node v26.10.0 and the [verified engine](verification.txt). The desktop suite was also running. These are reproduction examples and do not qualify a phone.

- [Journal replay](../test/mobile-follow.test.mjs). A cold observer took 1,144 ms to replay 1,000 signed blocks over loopback from one validator. The fixture contains a join followed by walks. Setup, engine loading and compilation are excluded. This measures only the catch-up path.
- [Observer traffic](../test/mobile-bench.mjs). Run `node test/mobile-bench.mjs`. In 15.740 seconds a separate observer followed eight blocks through a two-player settlement. It used three HTTP requests and transferred 8,618 bytes including the stream. The observer checked its block hash against a validator. The result excludes startup assets, TLS, player traffic and radio overhead. The short sample cannot predict a day of traffic.
- [Full queue](../test/mobile-load.mjs). Run `node test/mobile-load.mjs`. With 256 players, a single validator admitted 127 avatar updates followed by one settlement in 2,146 ms. It rejected a 129th transaction. The queue drained in order over blocks of 8,094, 8,094 and 2,359 transaction bytes. The three steps took 71, 21 and 6 ms. Replaying all 14 blocks from genesis in a fresh observer took 90 ms and reproduced the final state. Signing, fixture setup and networking are outside the timers. This exercises one transaction mix with one validator.
- [Raw results](mobile-desktop.json) include the engine hash and process memory. Process peaks cover Node, the test and the engine. They do not indicate browser memory.

The admission burst exceeded a two-second interval on this machine. Rechecking the pending queue on each arrival repeats work that a follower executing finalized blocks avoids. A full pool can also refuse a late dispute or settlement. Test congestion and admission fairness before public use.

## Release procedure

1. Run `CHROME_CHANNEL=chrome ./test.sh` and `node tools/mobile-release.mjs` to obtain the build fingerprint. Without a report the latter exits nonzero. Use `node test/mobile-bench.mjs` for a repeatable, short desktop comparison. It starts four validators, a hub, two players and a separate observer. Socket counters cover both directions, including event streams and HTTP headers. Engine and genesis are read locally. This excludes TLS, radio overhead, content downloads, UI and player input traffic.
2. On a physical phone with a fresh browser profile, use a loopback tunnel to ports 7100 through 7104 on the test machine. Keep the server private. On Android with USB debugging already authorized, `adb reverse tcp:7100 tcp:7100` forwards the hub. Repeat for each validator port. Use the printed chain ID and a new origin or profile. Keep personal wallet data out of the lab.
3. Start with at least 1,000 finalized blocks, including openings and settlements. Time a cold navigation through local verification of the target block from genesis, including download and compile. Compare the complete `document.body.dataset.state` at that height to a validator's `/view` state. Exercise a real two-player settlement, background the idle client for 24 hours with the network running, then wake, catch up and compare roots again. Record foreground catch-up traffic separately. Do not use the checkpoint shortcut for this test.
4. Collect peak browser process memory including its renderer, total site storage and both directions of background traffic with OS profiling. Use a dedicated profile and record the test network, history mix, browser version, OS, device model and measurement artifacts. Do not submit identifiers, seeds or account data.
5. Run `CHROME_CHANNEL=chrome npm run release:mobile -- /path/to/report.json`. This runs the suite and [checks the report](../tools/mobile-release.mjs). Missing data, a different build or a missed target blocks release. The report is a manual attestation. Review the raw evidence before publishing. A passing report applies only to the tested device and workload.

| JSON fields | Requirement |
| --- | --- |
| `build`, `physical`, `os`, `model`, `osVersion`, `browser`, `evidence` | Current fingerprint, true, Android or iOS, model, versions and evidence reference |
| `fromGenesis`, `blocks`, `coldMs` | true, at least 1,000, under 30,000 ms |
| `validatorRoot`, `phoneRoot`, `resumeVerified`, `matchSettled` | Same 64 lowercase hex digits, both checks true |
| `peakBytes`, `storageBytes` | Under 256,000,000 and 1,000,000,000 respectively |
| `backgroundSeconds`, `backgroundBytes` | At least 86,400 seconds and under 100,000,000 bytes |
