# Independent review · Worldchain

**Order: 1 Opus, 2 Astra, 3 Neon.** Use Opus as the engine base after fixing vote admission and recovery. Its strongest advantage is that the lobby and the game genuinely share an ECS. Both the browser and the hub independently check finality before a game begins. Astra is the fallback for a deliberately single-authority deployment. Neon has good settlement checks but its interactive path trusts a provisional server view.

I compared all three rounds of designs with the submitted Blood sources, bindings and tests. This phase was read-only. Astra’s previous run passed nine native tests, 1,025 length cases and seven Node suites. For Opus and Neon I reviewed the submitted test code and documented results. None of those Node suites independently establishes real Chromium behavior.

## 1 · Opus

**Keep.** `opus/src/ecs.blood:100–113,192–246,318–350` checks realm and size, enforces system writes at the table boundary, tracks ownership and emits replayable events. `opus/src/schema.blood:90–120` defines two schedules over those primitives. `opus/src/channel.blood:197–210,517–534` verifies map-dependent play and settlement. `opus/host/hub.mjs:99–110,121–130` waits for a final lease and persists ticks before publication. Independent game traces, event reconstruction and partition controls are especially useful evidence (`opus/test/matches.test.mjs:11–40`, `opus/test/engine.test.mjs:59–104`, `opus/test/consensus.test.mjs:111–167`).

**Fix before accepting consensus claims.** Early votes are checked against their supplied epoch, then attached to a later proposal by hash alone. Votes arriving after the block take a stricter path that checks its epoch (`opus/src/consensus.blood:335–340,360–383`). Different arrival orders can yield different quorum decisions and a locally produced certificate another node rejects. Key buffered votes by epoch, block and validator. Recheck membership at the counting boundary and assert identical outcomes for both delivery orders.

**Fix restart consistency.** `opus/host/node.mjs:33–43,73–83,89–98` can truncate an incomplete certificate tail, then accept a snapshot based on chain ID alone. It can also crash between journal and snapshot publication. Reconcile final height and hash at startup, preserve the durable vote record, and refuse or repair gaps before voting. Extend `opus/test/journal.test.mjs:25–74` to append another finalized block and serve a new follower after each recovery.

**Close two game recovery gaps.** Offers are volatile and removed after 15 seconds, including submitted offers awaiting finality. A finalized lease without an offer cannot start (`opus/host/hub.mjs:65–71,87–109`). A restored terminal log is marked done without retrying settlement (`opus/host/hub.mjs:143–149`). Persist the opening before submission, reconcile against final live leases and resubmit deterministic settlement bytes if still needed. Test restart before the first tick and after the last durable tick, before network publication.

## 2 · Astra

**Keep.** `astra/src/ecs.blood:32–95` checks actual changed columns and commits placement, systems and state groups. `astra/src/game.blood:50–107` binds each signed move to its exact prefix and needs at most nine signatures. `astra/src/chain.blood:143–155` independently reexecutes blocks. `astra/server.mjs:41–59` rebuilds from durable blocks. The simple authority model fits the brief. `astra/test.mjs:70–125,128–206` covers mutations, truncations, deadline boundaries, hub loss, restart and four concurrent tables.

**Fix ownership of time.** The same command path accepts public submissions and authority clock ticks (`astra/server.mjs:51–63,94–95`, `astra/src/chain.blood:95–116`). Clients can advance expiry without waiting for scheduled ticks. Separate Blood admission for client transactions and timer events, then test that only authorized ticks or accepted game transactions advance height.

**Fix local interaction.** `astra/client.mjs:82–113` shares a busy flag between polling and clicks. An apparently enabled button can silently drop input while synchronization is running. Separate polling from local signing and reconcile returned prefixes against the latest saved log. Exercise a deliberately delayed request in a browser. `astra/src/game.blood:100–105` also compares prefixes before validating the incoming log, so malformed data can be mistaken for conflicting signed histories.

The fixed eight seats, one immutable sprite and separate board representation limit reuse. Borrow Opus’s typed world, replaceable assets and paired opening. Preserve Astra’s small signed transcript as a second-game exercise only if needed.

## 3 · Neon

**Keep.** `neon/chain.blood:839–918` checks conservation across challenge, payout and timeout. `neon/game.blood:595–700` distinguishes contradictory signed ticks from incorrect transitions. `neon/tests/run_all.mjs:307–421` includes an independent root calculation and game oracle.

**Fix bounded lifetime.** `neon/consensus.blood:4,620–628,783–786` keeps every header and rejects additions at 1,024 stored blocks including genesis. The automatic driver keeps producing empty blocks because the notarized head stays ahead of finality, and swallows errors (`neon/host/demo.mjs:353–367`). Compact finalized history into a durable checkpoint, stop when useful work is final, surface refusals and test beyond the cap.

**Fix agreement at the browser boundary.** The hub starts sessions on notarization and sends a single validator’s head as JSON (`neon/host/demo.mjs:208–243`). The browser accepts that world directly (`neon/web/app.mjs:755–764,786–793`). It also executes the downloaded module to compute its own digest (`neon/web/wasm_client.mjs:32–47`). Require an independent pre-instantiation digest and finalized local replay. Test an opening that never finalizes.

**Fix restart and placement.** The cluster resets its epoch and the demo always resubmits bootstrap transactions despite journal recovery (`neon/host/validator.mjs:177–196`, `neon/host/demo.mjs:179–197`). Test a whole-server restart. Settlement guards the channel record but then directly changes player or hub nonces (`neon/chain.blood:707–724`). Use a common checked write path.

## Integration order

Keep Opus’s single engine and wire format. Take Astra’s genesis pinning and exhaustive short-message boundary tests, then Neon’s conservation check and conflicting-tick diagnostics. Gate release on the recovery cases above and a real two-browser run covering reload, independent replay, hub interruption and settlement.
