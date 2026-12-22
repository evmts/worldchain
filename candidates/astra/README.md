# Worldchain · Three in a row

An independent, local demonstration chain built in Anomaly Blood 0.0.19. Eight people share one lobby and can play four games concurrently. The browser, hub and block importer all run the same import-free `world.wasm`. One authority signs the chain. Every browser follows it by executing the blocks from genesis.

## Run

Requires Blood 0.0.19, matching clang and wasm-ld, and Node 26. No npm packages. On the panel machine, run `source ~/worldchain-panel/env` first.

```sh
./build.sh
node server.mjs
```

Open [seat 1](http://127.0.0.1:7411/?seat=0) and [seat 2](http://127.0.0.1:7411/?seat=1) in two browser contexts. Each clicks **Join** then **Ready**. Alternate cells 1, 4, 2, 5, 3 in reading order. Either player clicks **Settle**. Check that seat 1 earned a point on both screens. A rematch needs only **Ready** again. The other three pairs can play independently.

Browser seeds and signed moves persist in localStorage. One browser profile controls every seat it registers. Use one active tab per seat. A different profile can observe registered seats. The lobby includes a signed position command in the ABI. The demo UI shows membership, readiness, scores and play.

Restart on the same port with the same data directory to resume. One process owns each directory. `PORT=7412 WORLD_DIR=.world-second node server.mjs` creates another network on a fresh origin. Keep its files private. First contact trusts the server's interface and manifest, and the browser pins that manifest to its origin. A changed engine requires a new network.

## Verify

```sh
./verify.sh
```

The script runs native Blood tests and a 1,025-case input-length sweep, type checks, lints, builds, runs Node's integration suite and compares a second build from a fresh source directory. It makes no external requests. Browser automation is separate. Node exercises real WebAssembly and loopback HTTP. It does not assert anything about DOM layout.

- `src/ecs.blood` declares the dense columns, placement and allowed writers. The world root hashes the schema, system order, public keys, component rows, resources, sprite commitment and match records separately. The table index and seat number are stable IDs. An attempted cross-scope change rejects the transition.
- `src/game.blood` owns turns, cell writes, results, signed prefix replay and reconciliation. Each move signs a domain-separated SHA-256 commitment to the chain, table, unique match, exact previous signed bytes, ply and cell. The relay can only extend a verified prefix. Retries of shorter prefixes return the longer copy.
- `src/chain.blood` implements register, ready, move, settle, empty ticks, locks and expiry. Each signed ready accepts the permanently paired opposite seat. Two ready players open a game whose ID commits to both keys and consumed nonces. Active locks prevent lobby writes. A terminal log is sufficient to claim the score. A settlement publishes that log in its block.
- `src/main.blood` exposes one `wc_step(op, a, b, c, out)` function. Each byte slice crosses the ABI as pointer and length. The return is the number of bytes written or a negative rejection code. Each input has a 1,024-byte maximum. The first argument slice of stateful calls must be a local genesis or previously verified snapshot. Do not import a peer's snapshot. `engine.mjs` binds calls and decodes display columns. `server.mjs` handles HTTP, disk, clocks and random seeds. `client.mjs` renders, persists and exchanges bytes.

## Agreement and durability

The 128-byte manifest contains four 32-byte fields in order, authority key, engine SHA-256, sprite SHA-256 and network salt. Genesis hashes these with the schema and schedule. The sprite is an external eight-byte bitmap. A missing or incorrect sprite renders a default. No validator fetches external data for a block.

Each tick holds one transaction. The authority signs a header containing little-endian height, parent, chain, transaction digest and resulting world root. The root includes the incoming parent. The new head is derived from the signed header after verification. This avoids a self-reference. A follower validates the signature and parent, executes the command and compares the entire recomputed header. The Node tests independently recompute the commitments and verify signatures with Node crypto.

An accepted block is synced to a temporary file, renamed and its directory synced before publication. Recovery replays named block files from genesis, ignores unpublished temporary files and refuses malformed committed blocks. The hub uses the same file policy for complete signed logs. An independent browser replays the chain and validates the hub response before accepting an extension.

Only match locks, deadlines and final results enter lobby storage. Active boards and signed prefixes live with players and the hub. The browser signs and persists a move, renders it locally, then exchanges prefixes via `/hub/N`. Missing network data can delay play. Both sides retain their last accepted prefixes. Any holder of a complete log can bypass the hub by submitting a settlement to `/tx`. Conflicting histories freeze the client. The first valid terminal settlement in block order wins.

## Limits

- A trusted authority can censor, equivocate or halt. Clients reject conflicting extensions of their local heads. No cross-client fork detection, Byzantine tolerance or rollback protection exists. Losing the latest durable files can lose history. Do not run concurrent writers.
- The operator's reputation and prospect of future revenue are assumed to encourage timely delivery. Censorship and withheld moves remain possible. The demo serves authority and hub endpoints from one local process. The test disables the relay independently. No automated hub discovery, bonds, hidden state or private settlement.
- A player can stall. An unsettled game cancels before processing the transaction at opening height plus 100. While a game is active, the host proposes empty ticks every three seconds. Other blocks also advance deadlines. A stopped chain pauses expiry. Waiting seats cannot revoke ready, and registrations cannot rotate or leave.
- The engine is pinned and bounded by explicit record and move counts. No arbitrary uploaded WASM, fuel metering, state pruning or light proofs. Full history is replayed on reload. A trusted origin and local filesystem are required. Private test seeds are unencrypted. Blood cryptography is pre-alpha and unaudited. Use no real assets.
