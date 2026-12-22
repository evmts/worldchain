# Worldchain in Anomaly Blood 0.0.19

## Prove the execution boundary first

Set up Blood 0.0.19 with LLVM 23. Use a capability-free Blood package with one reachable `@export("wc_step")` entry. Build with `blood build world.step --emit cdylib --target wasm32-unknown-unknown -o world.wasm`. Pass tagged requests and bounded response buffers through exported memory using `blood_alloc` and `blood_free`. Run fresh instances of the identical pinned module in browser, hub, authority and validating follower. Node and browser bindings only transport bytes, supply platform I/O and render views. Blood decides every transition, validation and recovery action.

First gate native and freestanding Blood on SHA-256 and Ed25519 vectors, malformed signatures and identical encoded output. Check imports and exports. Treat unsupported primitives as explicit blockers. Anomaly crypto is pre-alpha and unaudited. No real assets.

## One world, separate commitments

Genesis binds network salt, authority key, artifact digest, schema, ordered schedule, capacities and initial root. Its hash identifies the chain. Verify the artifact before execution. Blood descriptors specify stable type IDs, placement, maximum size and permitted systems. Validate every write against these descriptors. Hash canonical little-endian tables in entity order with separate domains for identities, components, resources, systems, placement and active matches.

- Shared lobby stores keys, positions, nonces, scores, seat locks and height.
- External sprites store only kind, length and digest on chain. Verify before use or render a default. Block validity never requires downloads.
- Channel boards, turns and outcomes have separate roots. Derive events from transitions. Camera and optimistic overlays stay client-local.

## Play and agreement

Two players sign an opening binding chain, ordered seats, nonces and validity height. Its digest identifies the match. Lock both seats atomically. After confirmation, persist each signed three-in-a-row move before relay, binding match, ply, preceding root and cell. Predict locally. Replay missing suffixes, ignore duplicates and freeze conflicting histories.

Hubs protect reputation and future revenue by relaying promptly. Withholding remains possible. Switch hubs using saved logs. Anyone can submit a terminal witness. Blood replays at most nine moves, updates scores and releases locks once. First valid settlement wins. Expire unfinished games before transactions at height open plus 100 without points.

One authority signs height, chain, parent, ordered transactions digest and resulting root. Followers replay independently. Sync framed blocks before publication. On restart replay from genesis, discard only torn tails and halt on corruption or observed forks. Authority outage stalls deadlines. No Byzantine tolerance.

## Release gates

Run `blood check`, `blood lint`, `blood test`, clean-build digest comparison, independent test-only Node root checks, native/WASM differential game traces and malformed-block tests. Exercise two browser players, hub loss, direct settlement, lock races and follower restart. Defer quorum voting, bonds, metered uploads and long games.
