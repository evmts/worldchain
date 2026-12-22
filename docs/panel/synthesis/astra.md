# Worldchain · A lobby that can replay a match

## Choices from the three designs

- **Astra** bounds settlement to nine signed moves and runs the exact browser artifact on chain. Its original single world hash makes disagreements hard to isolate. Keep three-in-a-row and add independently checkable table roots.
- **Opus** makes block validity independent of fetching external data and specifies an independent verifier. Its interpreter and four-validator protocol add two substantial correctness problems before the first game. Keep the availability rule and verifier. Ship one signer and an independently validating follower first.
- **Neon** makes seat locks explicit and separates predictions from confirmed events. Its voting sketch omits round-change and locking rules, and a co-signed result could bypass actual gameplay verification. Adopt the locks and overlays. Replay every settlement.

## Next round · consensus and execution

Build a private independent chain in Zig 0.15.2. Compile one import-free, fixed-memory `world.wasm` for browsers, hub, authority and follower. Node supplies disk, HTTP and WebAssembly. Zig owns every rule, codec, signature check and transition. Pin the artifact by SHA-256 in a trusted genesis manifest distributed with each installation. Verify before instantiation. Missing or wrong code prevents startup. No arbitrary module uploads or interpreter. Bound execution through audited loops, fixed arrays, integer arithmetic and explicit input caps. Each call gets fresh memory and returns canonical bytes or a stable error.

Use little-endian integers, fixed-size keys and signatures, length-prefixed vectors, domain-separated SHA-256 hashes and Ed25519 signatures. Reject unknown tags, trailing data, duplicate rows, unsorted tables and overflow. Define these records.

- `Genesis(version, networkSalt, authorityKey, wasmHash, schemaHash, scheduleHash, limits, initialRoot)`. Its digest identifies the chain. Include limits of 64 players, 32 matches, 16 transactions and 64 KiB per block.
- `Header(chain, height, parent, orderedTxHash, worldRoot)`. The authority signs the header. The first parent is the genesis digest. Each subsequent parent commits to the preceding signed header.
- `WorldRoot` hashes tagged roots for entity IDs, typed component tables, resources, systems with ordered access masks, placement and open matches. Iterate by stable ID. Rehash whole tables initially. Derive events from transitions, indexed by height, transaction and ordinal. Keep peer state, queues and caches outside consensus.

A comptime registry defines type ID, scope, codec, maximum size and authorized systems. Generate scoped table access and reject undeclared queries at compilation. Transactions invoke named systems exclusively. Shared bytes include player keys, nonces, scores, locks, block height and match records. A committed avatar stores only `(kind, length, digest)`. Verify external bytes before rendering or use a default tile. Validators never fetch avatars. Channel cells, turn, ply and outcome have a separate root. Camera, animation and predicted writes remain client-local.

## Play, interruption and recovery

1. Register with a signed key and avatar reference. Both seats sign `Open(chain, orderedKeys, expectedNonces, validUntil)`. Its digest identifies the match. Atomically consume nonces, lock distinct free players and set expiry at opening height plus 100. Reject conflicting lobby mutations. Wait for confirmed opening.
2. The active player signs `Move(chain, match, ply, previousRoot, cell)`. Persist exact bytes before relay. Run authorize, place, resolve and advance locally. Overlay the prediction until the signed prefix is acknowledged. The hub validates, appends and serves missing suffixes. Clients replay independently, ignore exact duplicates and request gaps. Never overwrite a signed prefix on reconnect.
3. Assume hubs protect reputation and future revenue by relaying promptly. They have no signing authority over moves. A fabricated or reordered history fails replay. For conflicting valid prefixes freeze predictions, preserve both logs and identify the first double-signing player. A hub alone can withhold bytes or show stale prefixes. Switch relays using saved logs. Unseen moves may remain unavailable.
4. Anyone can submit `Settle(match, signedMoves)` directly. Reconstruct from empty cells, verify every move through the same WASM step and require terminal play with no extra moves. First valid settlement in chain order wins. Update scores and unlock once. Witnesses become public block data. Before transactions at expiry, cancel unfinished matches without points. Empty blocks advance deadlines. Stalling can deny a win.
5. Execute blocks atomically in scratch space. Followers verify signatures, linkage, transaction order and resulting root before accepting. Sync a framed journal before broadcasting or acknowledging a block. Replay from genesis after restart. Discard only an incomplete final frame. Halt on corruption or observed signed forks. Safety requires one non-equivocating authority. Its outage stops expiry and settlement.

## Implementation and evidence

Build schema, codecs and native game first, then WASM block import, journal, hub and browser. Supply one loopback demo command and pin Zig and Node. Compare two clean build digests.

Use an independent Node verifier for encodings, signatures and roots, plus a bitboard oracle for legal game prefixes. Differentially compare native Zig and WASM bytes and rejection codes. Preserve mutated seeds. Exercise invalid access, tampered roots, bad moves, expired opens, lock races, duplicate settlements, torn writes and forks. Run two browser contexts through hub interruption, recovery, corrupt avatars and direct settlement. Restart the independent follower and compare roots. Report browser evidence separately.

Later add quorum certification with tested partition recovery, metered downloadable systems, longer games with checkpoints and measured incremental hashing. No funds, slashing, privacy or availability guarantees in this round.
