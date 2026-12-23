# What Worldchain learned from eWASM

**Decision.** Keep one Blood engine pinned by genesis. Treat a published game as data for the engine's small integer interpreter. Expanding that language is a protocol change.

## What happened on Ethereum

The evidence points to a change of priorities and engineering tradeoffs. There is no single published list of defects whose resolution would have guaranteed adoption.

- In the [November 2020 Ethereum Foundation research AMA](https://www.reddit.com/r/ethereum/comments/jvkoat), researchers described the cost of displacing the existing EVM ecosystem, uncertain speedups from interpretation, the complexity of execution environments and the reduced priority of native sharded execution under the rollup roadmap. The [Foundation's account of the Merge](https://blog.ethereum.org/2022/01/24/the-great-eth2-renaming) describes how the existing execution layer continued.
- [Ipsilon's history](https://notes.ethereum.org/@ipsilon/about) describes how the team expanded its remit in 2019 and shifted most of its research to the EVM by 2021. The [Foundation's 2021 update](https://blog.ethereum.org/2021/08/12/ef-supported-teams-research-and-development-update-2021-pt-2) announced the new name.
- The original [eWASM design](https://github.com/ewasm/design/blob/master/README.md) already recognized the need for determinism, a defined host interface and [metering](https://github.com/ewasm/design/blob/master/metering.md). [Zheng et al., sections 4.3–4.4](https://arxiv.org/pdf/2012.01032) measured wide-integer arithmetic, metering and host transitions in contemporary implementations. Those results concern those clients and workloads. They do not predict Worldchain throughput or establish why a roadmap decision was made.

## Two execution boundaries

The browser and validator verify the SHA-256 digest of the **engine** before compilation. Its Blood standard library uses linear memory, a function table and ordinary integer SIMD. It executes in a fresh instance for each ABI call. The pinned engine is trusted code. Its identity does not establish correctness.

The engine interprets **cartridges** with [game_wasm.blood](../src/game_wasm.blood). Publishing saves a commitment to bytes. The engine checks the game before play and rechecks bytes during settlement. Only tests execute arbitrary cartridges directly with the host WebAssembly runtime to compare results.

For example, publishing a game writes a content digest and a publisher into the lobby. During play, two clients execute the same cartridge against signed inputs. A public settlement supplies the cartridge bytes and ordered inputs. A validator checks the digest and reruns the ticks inside the pinned engine before updating scores. A private room instead requires unanimous commitments and cannot mint public rewards.

This trades generality for predictable work. A custom ruleset can change a grid game without a validator upgrade. A new physics primitive, unrestricted compiled Blood game or larger VM needs separate protocol work. The two physics demos currently run locally.

| Concern | Shipping rule and check | Remaining cost or limitation |
| --- | --- | --- |
| Migration and tooling | The standalone lobby uses a documented [game ABI](../API.md) and a built-in compiler. [Game tests](../test/games.test.mjs) check template hashes, independent rules and execution across 576 combinations. | No Solidity compatibility, Ethereum storage migration or general WASI support. Engine upgrades require a fresh genesis today. |
| Determinism | No imports, floats, relaxed SIMD, start function or threads in the engine build. The [artifact check](../tools/check-engine.mjs) decodes the module with WABT. Games use canonical integers, fixed section order and a single export. Physics uses fixed-point arithmetic. | Host runtimes, the Blood compiler and the interpreter can still have bugs. Equal engine hashes can preserve a common bug. |
| Metering and termination | At most 512 bytes, eight functions, 32 locals including parameters per function, no loops or recursion. Each call adds its callee's cost. Both branches count. [Boundary tests](../test/wasm-budget.test.mjs) accept 4,096 and reject 4,097. A game at the limit runs for all 64 ticks, settles and replays from genesis. | This upper bound counts guest instructions. It does not price signature checks, host work, storage or memory traffic. |
| Cost across games | A 64-tick match has at most 262,144 guest instructions for one pass. [Block limits](../src/chain.blood) cap transaction count, individual size and aggregate bytes. | Replay, admission and pool revalidation can repeat work. A byte cap alone cannot guarantee a block deadline. The [full queue measurement](mobile.md#desktop-measurements) separates admission from final block replay. |
| Host calls and wide values | The game takes seven i32 and three i64 values and returns four i32 and one i64. No storage callbacks, host clocks, gas injection or 256-bit EVM emulation. The engine computes writes and verifies roots. | Encoding, copying and fresh instance creation still cost time. Raw WASM speed is a poor proxy for end-to-end performance. |
| Memory and traps | A cartridge has no linear memory, imports, globals, indirect calls, division or remainder. The [linker](../tools/wasm-ld) caps each engine memory at 64 MiB. The host treats traps as errors. | Process RSS includes the JS heap, code, buffers and other instances. Local resource exhaustion can halt a client. Never treat a host failure as a signed game result. |
| Cross-client agreement | [Differential tests](../test/games.test.mjs) compare 1,500 generated programs with native WebAssembly and check mutated modules for rejection or equivalent results. [Browser tests](../test/net-mobile.test.mjs) compare V8 and JavaScriptCore on final state, templates and physics. Two clean builds must match. | Desktop browser tests do not establish agreement on every CPU or every device. [Phone measurements](mobile.md) are a separate release requirement. |

## Before expanding the VM

Require a deterministic encoding, a worst-case work bound, a memory bound, explicit error semantics, cross-runtime vectors, malformed-input cases and a migration plan. Repeat the block, settlement and device tests. Keep the current subset until those checks exist. The compiler and protocol remain experimental and unaudited.
