# Worldchain (DEPRECATED · ARCHIVED)

> [!CAUTION]
> **Deprecated and archived (2026-12-28).** All Anomaly Blood projects across the portfolio have been discontinued. This repository is archived and unmaintained; design lessons are preserved for [evmts/tevm-games](https://github.com/evmts/tevm-games).

Build a game in your browser, publish it as WebAssembly, and play it in a state channel. The shared chain is the lobby. Each game has its own [ordered event stream](docs/design.md#ordered-event-streams). During a match, players run the game locally and exchange signed actions through an operator. Validators replay the result at settlement.

![Worldchain Arcade with the Gem Rush board, games from the network and local practice](docs/arcade.png)

**Private playtest.** The [Cloudflare and HTTPS guide](docs/devnet.md) covers deployment and recovery. The default local demo stays on loopback. Use disposable identities and play credits. The consensus implementation, game interpreter and Blood toolchain are experimental and unaudited. This repository runs a standalone network with four validators. It has no dependency on Ethereum or a hosted wallet provider.

**Mobile release requirement.** Every player can verify finalized blocks and execute the lobby locally. The default is replay from genesis. New clients can explicitly trust a signed checkpoint for earlier history. The [device gate](docs/mobile.md) requires physical measurements before claiming phone support. [Lessons from eWASM](docs/ewasm.md) explain the two execution layers and the remaining risks.

## Play on Cloudflare locally

Run `npm run cloud:local` with Node 26. It starts Cloudflare's open-source runtime directly. Open [the local arcade](http://localhost:8787/), deploy a game and choose **Copy link**. Another player can open the verified game in a separate browser profile. Run `npm run cloud:test` after installing the browser test dependencies to exercise a restart during play.

## Play locally

With Node 26, run the included [WASM module](world.wasm) directly from this checkout.

```sh
node host/demo.mjs data-v3
```

Open [Worldchain Arcade](http://localhost:7100/). **Practice** works without an account. **Create** opens the editor. For an online match, open two browser profiles, create passkey wallets with different player names, select the same published game and choose **Find match**. Use the arrow keys, WASD or touch controls.

The wallet requires WebAuthn with user verification and PRF support. Keep the encrypted record in this browser. A passkey alone cannot restore the account on another device. In the demo, [Ann](http://127.0.0.1:7100/#auto=ann) and [Bob](http://127.0.0.1:7100/#auto=bob) use disposable test identities and play automatically. Remove the fragment and reload the same tab to take control.

The demo uses loopback ports 7100–7104. Use Ctrl-C to stop and run the same command to resume. **Start fresh for this engine.** Even earlier v3 directories pin different WASM bytes. Consensus version 3 limits blocks to 8 KiB and cannot read earlier histories. Keep old directories intact. After changing the module, use a new directory and port, for example `PORT=7110 node host/demo.mjs data-next`. Use one writer per directory.

## Make and deploy a game

![Editing Comet Dash, placing gems and playtesting against the bot](docs/create-play.gif)

Start from one of six [studio templates](docs/studio.png). Paint the board, change movement and scoring, then play against a bot. **Export WASM** creates an independent file. **Deploy game** uploads and verifies it, requests a signature and waits for the chain to finalize its publisher and digest. You can install a new game without upgrading validators or changing genesis.

The deployable format supports two players, an 8×8 board, 64 ticks and a bounded integer WASM program up to 512 bytes. Pong and Sky Steps use the separate local 2D physics engine. [Client and CLI guide](docs/arcade.md) · [Game SDK](API.md) · [Physics](docs/physics.md) · [Wallet](docs/wallet.md)

## How it works

The [Blood](https://github.com/anomalyco/blood/releases/tag/v0.0.19) implementation compiles to one import-free `world.wasm`. It drives the ECS, consensus, wallet authorization, channels, rollback, editor, game compiler and game execution. JavaScript connects these to the DOM, canvas, WebAuthn, WebCrypto, IndexedDB, processes and sockets. Genesis pins the engine and registry.

- **Lobby.** A [Simplex BFT implementation](docs/simplex.md) based on [Commonware](https://github.com/commonwarexyz/monorepo/tree/6266975a3acf92e903269e1ec4e3ffbfaff6669a/consensus/src/simplex) replaces Streamlet. Three of four validators form a quorum. Browsers replay from genesis by default.
- **State.** The [registry](src/schema.blood) separates shared rows, content commitments, channel state and rendering. Clients verify downloaded content against the chain.
- **Play.** Signed openings lock the players' seats. The browser [predicts and rolls back](docs/rollback.md). The operator can delay or omit input. Equivocation and incorrect signed roots can cost it bonded credits.
- **Rooms.** The [room SDK](docs/rooms.md) supports two to eight members. They keep the state private, checkpoint a salted commitment and can replace the operator together. Try the [terminal race](docs/examples/grid-race.mjs). Rooms need a separate message transport.
- **Wallet.** A [Tempo-inspired](https://github.com/tempoxyz/tempo/blob/main/tips/tip-1049.md) root account gives access keys explicit permissions and limits. These are Worldchain accounts with local passkey protection.

![Two seats open a channel, play signed ticks and settle the result in the shared world](docs/how-it-works.gif)

[Protocol and trust model](docs/design.md) · [Prior art](docs/references.md) · [Devnet review](docs/panel/devnet.md) · [Mobile review](docs/panel/v3.md) · [v2 review](docs/panel/v2/README.md) · [Original comparison](docs/panel/README.md)

## Game views

![The published Comet Dash cartridge in a live match with the rollback inspector](docs/cartridge.png)

<p>
  <a href="docs/pong.png"><img src="docs/pong.png" width="48%" alt="Local paddle game"></a>
  <a href="docs/platform.png"><img src="docs/platform.png" width="48%" alt="Sky Steps platformer"></a>
</p>

<details><summary>Earlier Gem Rush recordings from the original client</summary>

![Gem Rush gameplay](docs/gem-rush.gif)

![Nova and Rio see the same signed game from opposite seats](docs/two-views.gif)

</details>

## Rebuild and test

Use OpenSSL 3 for the transport test certificates, [Blood 0.0.19](https://github.com/anomalyco/blood/releases/tag/v0.0.19) with its bundled standard library, LLVM 23 Clang and wasm-ld, WABT (wasm2wat and wat2wasm, tested with 1.0.36 git~1.0.37), and Node 26. If the compiler cannot locate the tools, set `BLOOD_CC` and `BLOOD_WASM_LD` to the absolute paths of the matching executables. Both scripts accept `WORLDCHAIN_ENV` pointing to an optional trusted shell environment file. Run `./build.sh` to regenerate the module after editing Blood. Each build uses a fresh project database. Genesis pins the artifact, so machines joining the same chain must use identical bytes.

```sh
npm ci
npx playwright-core install --only-shell chromium webkit
./test.sh
```

With Chrome already installed, install WebKit with `npx playwright-core install webkit` and use `CHROME_CHANNEL=chrome ./test.sh`. Playwright is a test dependency only. The test script runs native Blood tests and seeded properties, type checking, lint, two clean WASM rebuilds and the Node suites, including Chromium, WebKit and multi-process restart tests. `node test/bench.mjs` measures selected local operations. It does not measure network throughput.

[Test results](docs/verification.txt)

## Find the code

| Path | Responsibility |
| --- | --- |
| [schema](src/schema.blood) · [ECS](src/ecs.blood) | Data placement, system permissions, tables, events, roots |
| [rules](src/rules.blood) · [channels](src/channel.blood) | Fixed ticks, signed inputs, replay, settlement and evidence |
| [chain](src/chain.blood) · [consensus](src/consensus.blood) | Lobby transactions, block execution and finality |
| [codec](src/codec.blood) · [ABI](src/abi.blood) | Canonical bytes and the WASM entry point |
| [host](host/) · [web](web/) | Validator and hub processes, browser client and game |
| [tests](test/) | Independent reference calculations, network tests and browser checks |

## Tested behavior

The [checkpoint tests](test/checkpoint.test.mjs) verify that `GET /checkpoint` returns the certified head and excludes pending work. They compare replay from a checkpoint with replay from genesis through a lease expiry. The [block limit tests](test/block-limit.test.mjs) check the order of a burst spanning multiple blocks.

Run the linked tests from the repository root.

```sh
node --test --test-concurrency=1 test/bootstrap.test.mjs test/block-limit.test.mjs test/checkpoint.test.mjs
```

If you change a linked test, update this page in the same change. [How Smithers checks the links](https://github.com/smithersai/action/blob/2c1ef951d3fdb397325333f7c3a26429e5a315af/docs/impact.md)
