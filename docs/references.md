# Prior art and design questions

## What runs locally?

[Tevm's memory client](https://node.tevm.sh/reference/memory-client/) puts a real execution engine inside an application. [Tevm MUD](https://mud.tevm.sh/guides/how-it-works) executes pending calls over the last confirmed state. It can throw away the prediction and replay the remaining queue. For Worldchain the useful property is that a developer can write a rule once. The renderer consumes a predicted view, while a separate durable record says which messages peers accepted.

[MUD Store](https://mud.dev/store/introduction) gives game state named tables. [Systems](https://mud.dev/world/systems) own behavior and [replication](https://mud.dev/guides/replicating-onchain-state) lets clients mirror writes. A game engine also needs to know which tables are shared, leased to a channel, delivered on demand or entirely local. Treat that distinction as part of the schema.

[Bevy systems](https://docs.rs/bevy/latest/bevy/ecs/system/) can run in parallel and need explicit ordering when order matters. [Fixed simulation steps](https://bevy.org/examples/movement/physics-in-fixed-timestep/) decouple physics from rendering. [Bevy entity handles](https://docs.rs/bevy/latest/bevy/ecs/prelude/struct.Entity.html) belong to one world. Use protocol identities and canonical iteration for replay. Keep input sampling, camera and interpolation outside agreement. A gameplay trigger tied to an animation needs a deterministic tick, even if a screen never drew that frame.

## What must everyone agree on?

[State channels](https://ethereum.org/developers/docs/scaling/state-channels/) keep a bounded group in sync. Participants need enough evidence to exit, and challenge-based exits require watching the chain. [Nitro](https://docs.statechannels.org/protocol-tutorial/0070-finalizing-a-channel/) distinguishes unanimous finalization from forced progress. [XAYA Arcade](https://test-arcade.xaya.io/docs/rules-blob) offers a particularly relevant example of a constrained WASM game judge with explicit limits on dispute evidence.

[Optimistic rollups](https://ethereum.org/developers/docs/scaling/optimistic-rollups/) and [validity rollups](https://ethereum.org/developers/docs/scaling/zk-rollups/) commit batches to another chain. Their approaches to verifying execution differ. Worldchain has its own lobby and no parent network. There is no imported Ethereum finality. [Data availability](https://ethereum.org/developers/docs/data-availability/) is a separate issue in every design. A correct hash authenticates bytes someone supplies. If a game needs those bytes to settle, it needs a delivery and recovery rule as well.

[CometBFT's consensus assumptions](https://github.com/cometbft/cometbft/blob/main/spec/abci/abci%2B%2B_comet_expected_behavior.md) and [deterministic application requirements](https://github.com/cometbft/cometbft/blob/main/spec/abci/abci%2B%2B_app_requirements.md) illustrate the distinction between agreeing on order and verifying the resulting state. Counting signatures alone does not solve coordination across rounds. [Commonware Simplex](https://github.com/commonwarexyz/monorepo/tree/6266975a3acf92e903269e1ec4e3ffbfaff6669a/consensus/src/simplex) does it with one leader per view and two kinds of quorum, one that finalizes and one that gives up. Worldchain [ports its state machine](simplex.md).

## Earlier work in evmts

- [Channels](https://github.com/evmts/channels) binds a channel to fixed participants and parameters and derives application state from events.
- [Tevm Games](https://github.com/evmts/tevm-games) separates Zig rules from rendering. Its existing Base contract distinguishes a hub's chosen stream from proof of valid execution. Those are different claims even when every machine runs identical code.
- [Guillotine](https://github.com/evmts/guillotine) specializes execution at compile time. [ZEVM](https://github.com/evmts/zevm) separates the execution core, host boundaries, block import and independent reference tests. They inform the structure and test strategy of the Blood code. Neither supplies Worldchain's runtime.

## Compiler

All three implementations target [Anomaly Blood 0.0.19](https://github.com/anomalyco/blood/releases/tag/v0.0.19). Its [WASM examples](https://github.com/anomalyco/blood/tree/v0.0.19/bench/wasm) show the freestanding ABI. The [upstream release notes and warnings](https://github.com/anomalyco/blood/blob/v0.0.19/README.md) matter here. Compiler and libraries are pre-alpha. Keep test keys and game credits isolated from real assets.
