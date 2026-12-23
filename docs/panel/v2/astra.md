# Astra proposal

Opus owns integration. Freeze versioned canonical codecs and Blood entry points first. Use `step(state, event) → state, effects` for validator, operator and browser. Hosts supply monotonic time, entropy, storage, sockets and rendering. Introduce fresh genesis, state and signature domains.

## Simplex

Implement the single-view-term Ed25519 profile of Commonware 6266975a, crediting its Apache source. Defer stable terms, optimistic handoff, VRF and lazy verification. Genesis finalizes view zero. Enter view one. Rotate leaders by view. Timeouts never advance views alone.

- Sign chain, epoch, view and vote kind, binding parent view and block digest for notarize and finalize. Count distinct authorized signers on identical subjects. Require 2f+1 of 3f+1.
- Leader notarizes first. Notarize at most once after checking leadership, deterministic execution, finalized or certified notarized parent and every intervening nullification. Reject new notarize votes after local timeout.
- Gossip quorum certificates independently of payload availability. Fetch missing ancestry and bodies. Successful deterministic certification of a notarization advances one view. Finalize only after certification, absent leader equivocation or local nullify. Continue pending certification across nullification until covered by finalization.
- Leader and advance timers fire at 2Δ and 3Δ. Cancel the former on proposal. Timeout or invalid payload triggers nullify, mutually exclusive with finalize. Retry with the best preceding certificate. Nullification or finalization advances to the successor. Finalization commits all ancestors in order after verified reconstruction.
- Sync local decisions, certificates and certification outcomes before publication. Recover in parent order, reconcile finalized hashes, reject conflicts and page historical repair independently of bounded hot state.

## Games and wallet

Blood SDK compiles authored tables, schedules, integer physics and assets to bounded game packages for a shared deterministic interpreter. Publish immutable manifest digests independently of genesis. Pin package, operator, roster, deadlines and recovery rules per channel. Carry execution witnesses through settlement. Preserve Gem Rush and prove independence with another game.

Keep ordered dirty-row deltas, checkpoint rings and signed input histories. Rewind to the last agreed tick on mismatch, replay through predictions and request a verified snapshot beyond retention. Compare incremental roots against full reconstruction.

Blood editor commands drive preview, undo, publish, play and inspectable timeline diffs. Operators advertise versions and persist resumable matches. A Tempo-style wallet authorizes scoped Ed25519 access keys with independent nonce lanes, action limits, expiry and revocation. Pin capabilities for live leases so revocation cannot invalidate prior signatures. Use disposable identities without payments.

## Verification

Independent signature and transcript oracles, partition and equivocation schedules, missing-body repair, crash cuts, unauthorized wallet actions, rollback parity and two-browser publish-to-settlement runs gate integration.
