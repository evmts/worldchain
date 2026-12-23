# Private devnet review

Opus led the host implementation. The panel proposed designs independently, compared the three approaches and divided implementation by subsystem. The [v3 limits](v3.md) and the requirement for physical phone evidence remain in force.

| Contributor | Work retained |
| --- | --- |
| Opus | Add opt-in HTTPS with pinned origins. Share matchmaking, signed openings and recovery between the filesystem and the Cloudflare SQLite host. Deliver signed ticks only after durable storage. |
| Astra | Reserve four settlement slots and four fault slots in Blood. Replay the proposed order before promoting a witness. Exercise the real five-process CLI through loss and recovery of a voter. |
| Gemini Neon | Share a chain, finalized map ID and content digest. Check the downloaded bytes before opening. Require a separate action to play. Include clipboard fallback and phone controls. |

## Decisions during integration

- Each voter owns its own signing history. The Cloudflare objects share an administrator. The [HTTPS setup](../devnet.md#independent-https-operators) also works with separate administrators.
- A refused peer reply no longer skips the rest of the batch. A request wakes a dormant hub and probes its peers. Preserve RPC capacity for catch-up when transactions fill the queue.
- Keep witness arrival order. A settlement that needs an earlier opening may stay behind ordinary traffic and delay later proofs. Reserving slots does not bound settlement latency. The [full queue experiment](../mobile.md#desktop-measurements) measures a specific burst.
- Reject conflicting game links before any automatic join. A publisher must own the finalized row for the operator's default game.
- A browser may have verified a new wallet grant while the operator still sees only the player. The operator waits for the requested height before queueing or checking signatures. The [wallet regression](../../test/wallet.test.mjs) withholds a real certificate and then delivers it.

The [verification log](../verification.txt) includes the separate HTTPS process test and a local Cloudflare runtime restart during a browser match. Remote placement, operator independence, sustained capacity and physical phone behavior need separate evidence. This review is not a protocol audit.
