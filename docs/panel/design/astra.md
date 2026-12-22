# Worldchain · One replayable world

Ship a private chain with one block signer, an independently validating follower, a replaceable game hub and two browser players. The first game is three-in-a-row. Nine moves bound settlement cost while exercising turns, contested cells, wins, draws and abandonment. A match feels instant because neither a block nor a hub acknowledgment gates local rendering.

## One program at every boundary

Compile Zig 0.15.2 to one freestanding, import-free `world.wasm`. Node supplies HTTP, disk and WebAssembly execution. The browser supplies WebAssembly, IndexedDB, signing and rendering. Keep every transition, including block verification, inside Zig. Both hosts verify the artifact against a trusted genesis manifest **before** instantiation. The manifest binds protocol version, network salt, authority public key, initial world, schema, schedule and artifact digest. Hash these canonical bytes for the chain ID. Pass the manifest in as data to avoid a self-referential build.

Expose a bounded input/output buffer and operations for initializing a world, previewing a move, applying a transaction and verifying a block. Use fresh instances over a cached compiled module, explicit state bytes, checked integer arithmetic, fixed arrays and stable error codes. No clock, random input, floating point, hidden mutable state or uploaded programs. A trap discards the candidate. Only the audited build runs, so v1 needs no arbitrary-code metering.

## Placement is a consensus rule

A Zig comptime registry assigns each type a stable ID, scope, maximum size, codec and permitted writers. Generate deterministic table iteration and check system access at compile time. Reject undeclared fields and wrong-scope writes at decoding. No generic remote table writes.

| Engine data | Placement and authority |
| --- | --- |
| Entity identity and lifecycle | Global player IDs derive from public keys. Match IDs derive from chain ID, ordered seats and opener nonce. Nine cell IDs exist only inside a match. |
| Components | Lobby stores player key, nonce, occupied seat and score inline. Cell ownership lives in channel state. Avatar components contain only a SHA-256 digest of a bounded external sprite. |
| Resources | Global height and match deadlines advance by block. Turn, ply and outcome advance by accepted move. |
| Systems | Genesis commits to code and ordered system descriptors. Match order is authorize, place, resolve, advance. Only settlement projects results into the lobby. |
| Other engine state | Signed moves witness replay. Events and indexes derive from committed transitions. Caches, predicted overlays, input and animation never enter roots. |

Encode tagged, length-bounded little-endian records in type and entity order. Reject duplicates, trailing data, overflow and noncanonical ordering. Hash the schema commitment and canonical global bytes for the world root. Channel roots commit separately to match ID and canonical game bytes. Fetch sprites by digest, verify size and hash before decoding, and fall back to a built-in tile. Missing rules halt validation. Missing cosmetics never do. A hash cannot guarantee retrieval.

## Play and settle

1. Signed registration puts players in the global lobby. Two signatures authorize an open with both expected nonces and a fixed block lifetime. Lock both seats atomically. Wait for confirmed open before signing moves.
2. Sign each move over a domain tag, chain ID, match ID, ply, previous channel root and cell. Infer the author from the turn. Persist before sending. Apply locally through the same Zig step used for settlement. The hub verifies and appends exact signed bytes, acknowledges duplicates and serves missing suffixes. Peers independently replay before accepting. On a conflicting prefix, freeze prediction and retain both receipts.
3. Either player or the hub submits the terminal signed log. Validators reconstruct the initial board and replay every signature and move. Reject incomplete games, extra moves and stale matches. Commit result, scores and seat release once. Blocks publicly retain the witness. Intermediate boards stay off the global tables.
4. Before transactions at the expiry height, cancel unfinished matches and release seats without points. Allow empty blocks. A player can stall. If a player signs conflicting moves, the first valid terminal settlement in chain order wins. There is no dispute court or real money.

Assume operators value reputation and future game revenue enough to relay promptly. Hubs can delay or withhold moves, so clients retain receipts and may switch hubs or submit directly. Already withheld bytes cannot be recovered by consensus.

## Agreement and recovery

Use domain-separated Ed25519 signatures and SHA-256 commitments. The authority signs height, parent, chain ID, ordered transaction commitment and resulting root. Cap players, transactions, witness bytes and block size before allocation. Followers independently execute the whole block in scratch space, rejecting any failure. Append and sync a length-framed block before publishing its head. Recover by replay from genesis, discarding only a torn final frame. Halt on corruption or competing signed headers at the same height. Safety assumes an honest non-equivocating signer. Censorship and outages remain possible. Later replace header certification with a quorum while keeping execution unchanged.

## Build and prove

- Pin Zig and Node, build twice from clean directories and compare artifact digests. Start with native Zig tests for placement, canonical encoding, every game outcome and invalid transitions. Compare legal prefixes against an independent bitboard oracle.
- Replay seeded valid and mutated transcripts through native Zig and actual WASM. Compare bytes, errors and unchanged state after rejection. Retain failing seeds. Cover wrong network, signature, parent, post-root, expiry boundaries, altered witnesses, repeated settlement and journal interruption.
- Run separate authority, follower and hub processes on loopback. Exercise two real browser contexts through register, open, disconnected prediction, duplicate delivery, reload, catch-up and settlement. Check sprite corruption fallback and identical follower roots after restart. Record browser evidence separately from Node tests.
- Add a second game through new registered components and ordered systems. Version the manifest for upgrades. Introduce incremental commitments only after measuring replay and root costs.
