# Worldchain

A standalone game chain. Walk around a shared lobby, pair up, play a real-time match through a game operator, and bring the result back to the lobby. No Ethereum node, bridge, wallet service or parent chain.

The lobby and each match are worlds in one entity-component-system engine. **Anomaly Blood** implements the engine, consensus, transaction rules, channel protocol and Gem Rush. One import-free `world.wasm` runs in the browser, the hub and all four validators. JavaScript supplies storage, transport, scheduling, matchmaking and rendering. Genesis pins the exact WASM and the schema.

**Local experiment only.** Use disposable keys and play credits. [Blood 0.0.19](https://github.com/anomalyco/blood/blob/v0.0.19/README.md) is pre-alpha and its cryptography is unaudited. This network has no public deployment or security audit.

[Protocol and trust model](docs/design.md) · [Research](docs/references.md) · [Panel, candidates and reviews](docs/panel/README.md)

## Play Gem Rush

With Node 26, run the included [WASM module](world.wasm) directly from the checkout. The demo has no npm dependencies.

```sh
node host/demo.mjs
```

1. Open [the lobby](http://127.0.0.1:7100/) in two separate browser profiles. Each profile has its own player key in IndexedDB.
2. Join with different names. Choose **Find match** in both windows.
3. Move with the arrow keys, WASD or the mobile controls. Your piece is blue. Collect more gems than your opponent in 64 ticks.

For automatic play, open [Ann](http://127.0.0.1:7100/#auto=ann) and [Bob](http://127.0.0.1:7100/#auto=bob) in separate profiles. An ordinary reload restores a saved player. Refresh without the auto fragment to take control.

The demo uses ports 7100–7104 on loopback. Stop with Ctrl-C and restart to reuse `data/`. After a module change, use a new directory and origin, for example `PORT=7110 node host/demo.mjs data-next`. Existing keys and history belong to the old chain. Never start two writers on one data directory.

## Rebuild and test

Use [Blood 0.0.19](https://github.com/anomalyco/blood/releases/tag/v0.0.19) with its bundled standard library, LLVM 23 Clang and wasm-ld, and Node 26. If the compiler cannot locate the tools, set `BLOOD_CC` and `BLOOD_WASM_LD` to the absolute paths of the matching executables. Both scripts accept `WORLDCHAIN_ENV` pointing to an optional trusted shell environment file. Run `./build.sh` to regenerate the module after editing Blood. Each build uses a fresh project database. Genesis pins the artifact, so machines joining the same chain must use identical bytes.

```sh
npm ci
npx playwright install chromium
./test.sh
```

With Chrome already installed, omit the browser download and use `CHROME_CHANNEL=chrome ./test.sh`. Playwright is a test dependency only. The test script runs native Blood tests and seeded properties, type checking, lint, two clean WASM rebuilds and the Node suites, including real Chromium and multi-process restart tests. `node test/bench.mjs` measures selected local operations. It does not measure network throughput.

[Test results](docs/verification.txt) · [Desktop screenshot](docs/desktop.png) · [Mobile screenshot](docs/mobile.png)

## Find the code

| Path | Responsibility |
| --- | --- |
| [schema](src/schema.blood) · [ECS](src/ecs.blood) | Data placement, system permissions, tables, events, roots |
| [rules](src/rules.blood) · [channels](src/channel.blood) | Fixed ticks, signed inputs, replay, settlement and evidence |
| [chain](src/chain.blood) · [consensus](src/consensus.blood) | Lobby transactions, block execution and finality |
| [codec](src/codec.blood) · [ABI](src/abi.blood) | Canonical bytes and the WASM entry point |
| [host](host/) · [web](web/) | Validator and hub processes, browser client and game |
| [tests](test/) | Independent reference calculations, network tests and browser checks |
