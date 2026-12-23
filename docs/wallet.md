# Passkey wallet

A player's identity is an Ed25519 **root key**. The wallet keeps it encrypted under a passkey and uses it only for approvals. The root authorizes **access keys** on chain, and those sign everyday actions. The design follows [Tempo's access key model](https://github.com/tempoxyz/tempo/blob/main/tips/tip-1049.md) for root control, scopes, spending caps, expiry and revocation. Worldchain has its own signing format, account identifiers and grant tables. Tempo wallets cannot sign these transactions directly. [JavaScript API](wallet-api.md).

| | Root key | Access key |
| --- | --- | --- |
| Held as | AES-GCM ciphertext in IndexedDB | Non-extractable `CryptoKey` in IndexedDB |
| Used | After the passkey verifies the user, once per approval | Until it expires, is revoked or is locked |
| May sign | Everything | Only its scopes: walk, avatar, map, bond, play |
| Limits | None | Expiry height, credits, actions, its own nonce lane |
| May grant or revoke | Yes | Never |

## What the chain enforces

[`wallet.blood`](../src/wallet.blood) checks every rule, so a modified client gains nothing.

- **Grant.** The root signs the key, scopes, expiry height, credit ceiling and action count. The new key signs its consent, so nobody can claim a key they saw in someone else's pending grant. A key belongs to one account and cannot also be a player.
- **Serial.** A grant is named by the root nonce that made it. A transaction signature covers the chain, the root key and the serial. An opening signature covers the channel id and the serial. Both therefore die with the grant, even if the root authorizes the same key again.
- **Use.** Each transaction or opening takes one action. A bond also takes its amount from the credit ceiling. A refused use costs nothing.
- **Expiry.** A grant lasts at most 172,800 blocks, four days at the default 2 s interval.
- **Revocation.** Only the root revokes, one grant or all of them. It takes effect in the block that includes it.
- **Matches.** Opening a match pins the key that signed for the seat. Later moves and the settlement are checked against that key, so revocation or expiry cannot undo moves already signed. A revoked key can finish that one match and open no other.
- **Grant capacity.** An account holds up to eight grants. Every account can always hold one. Further grants share 64 places across the chain, because each unfinalized block in a node's snapshot carries the whole table.

## What the browser does

1. `create` makes a passkey that requires user verification, and reads a 32-byte secret from its PRF extension.
2. HKDF-SHA-256 turns the secret into an AES-256-GCM key. The browser generates the root key and wraps it. The authenticated data covers the chain, the root key and the credential.
3. An approval asks the passkey again, unwraps the root as a non-extractable key, signs and drops it.

Login replaces grants created by this browser. The wallet keeps their public keys until replacement is visible in chain state, including when a previous submission was lost. A live two-seat match keeps its own signing key across grant rotation or revocation. **Lock wallet** also removes these local seat keys and stops room signers in other tabs. A local lock leaves on-chain grants intact. A player who locks mid-match may have to wait for the lease to lapse.

The browser's WebCrypto does all of this. Private keys never become readable bytes in JavaScript. The PRF secret does, briefly, and is overwritten after use.

## What this does not protect

- **A hostile page wins.** Script running in the page can use the access key within its limits, and can misuse an approval while the player makes it. The passkey prompt does not show what will be signed. The hub serves the page, so the player trusts the hub for this.
- **Losing the browser's data loses the account.** The passkey alone cannot rebuild the root. There is no export, recovery or root rotation.
- **Expiry counts blocks.** An idle chain makes none, so a copied access key outlives its minutes until blocks resume. The honest wallet also stops at the wall-clock time.
- **The chain never sees the passkey.** It checks Ed25519 only. The passkey guards the ciphertext and is not a second signature.
- **Hubs and validators use seed files.** The disposable `#auto` player keeps a seed in session storage. Hub signatures on openings and ticks are always by its root.
- Blood's cryptography is unaudited. Use test accounts only.

## Moving from the seed client

This version changes the registry, so it needs a new genesis. Old accounts do not carry over, and nothing should import an old seed: it was stored in plaintext.

1. Serve the page at `http://localhost:7100`. Passkeys do not work at `127.0.0.1`.
2. Create a `Wallet` for a player. Keep `SeedSigner` for `#auto`, and stop creating a seed otherwise.
3. Remove an old `seed` entry only after the player has a wallet and has finished any open match. That seed still controls its account on the old chain.

## Bytes

Integers are little-endian `u32` unless noted. `H` is defined in [design.md](design.md#byte-layout).

| Value | Bytes |
| --- | --- |
| Access row | key 32, account, serial, scopes, expires, next nonce, credits, actions |
| Seat row | lease, key 32 |
| Scopes | walk 1, avatar 2, map 4, bond 8, play 16 |
| Authorize, kind 16 | key 32, scopes, expires, credits, actions, signature 64 by the new key over `H("wc/enroll", chain, root key, key)` |
| Revoke, kind 17 | serial, or 0 for all |
| Transaction by an access key | kind + 128, key 32, nonce, body blob, signature 64 over `H("wc/access", chain, root key, serial, kind u8, key, nonce, body)` |
| Opening by an access key, kind 133 | opening, two serials with 0 for a root, signatures by seat 0, seat 1 and the hub |
| Seat signature by an access key | over `H("wc/open-access", channel id, serial)` |
| Sealing key | HKDF-SHA-256 of the PRF secret, salt 32, info `"worldchain root key 1\0"` + chain id |
| Sealed root | AES-256-GCM of the PKCS #8 key, authenticated data chain id + root key + credential id |
