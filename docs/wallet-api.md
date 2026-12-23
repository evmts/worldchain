# Wallet API

A passkey unlocks an account's root key. The root authorizes short-lived access keys on chain. Access keys do the everyday signing, inside limits the chain enforces. [How it works and what it does not protect](wallet.md).

```
passkey --PRF--> AES key --unwraps--> root key --signs--> JOIN, AUTHORIZE, REVOKE, anything
                                                              |
                                      access key --signs--> walk, avatar, map, bond, openings, moves
```

## Open the page at localhost

WebAuthn refuses IP addresses. Passkeys fail at `http://127.0.0.1:7100` and work at `http://localhost:7100`. The hub and validators answer to both names. Browser storage is separate for each, so send the player to one of them before creating a wallet:

```js
import { Wallet, SeedSigner, passkeySupport } from '../web/wallet.mjs';

const support = await passkeySupport();
// { ok: true }
// { ok: false, why: 'NeedsDomain', url: 'http://localhost:7100/' }  offer this link
// { ok: false, why: 'Unsupported' | 'NoPrf' }                       show why
```

## Signers

`Wallet` and `SeedSigner` have the same four members, so a client holds one signer and never a seed.

| Member | Result |
| --- | --- |
| `key` | The account's root public key. Empty until a wallet exists, so it matches no player. |
| `send(kind, body, { chain, world, submit })` | Signs one transaction and passes it to `submit(tx)`. `world` is a function that returns the predicted world's bytes. |
| `open({ chain, world, opening, map })` | `{ sig, serial }` for an opening. `world` is the final world's bytes. |
| `act(session, seat, action)` | The signature for one move. |

`SeedSigner` answers synchronously and throws synchronously, as the client does today. `Wallet` returns promises and sends one transaction at a time, so quick steps cannot reuse a nonce. Use `new SeedSigner(engine, seed)` for `#auto` and headless tests only.

## Wallet

```js
const wallet = new Wallet({ engine, chain, epochMs, store });
await wallet.load();
```

`store` needs `get`, `put`, `drop` and `once`, as `IdbStore` in `ui.mjs` has. It must keep `CryptoKey` values, which IndexedDB does.

| Call | Passkey prompt | Effect |
| --- | --- | --- |
| `create({ name, world, limits })` | One or two | Makes the passkey, the root key and the first access key. Returns `{ key, txs }`: join, then authorize. |
| `login({ world, limits })` | One | Makes a new access key and revokes the one it replaces. Returns `{ txs }`. |
| `approve({ world, steps })` | One | Signs `[{ kind, body }]` with the root key. Returns `{ txs }`. |
| `revoke({ world, serial })` | One | Revokes one access key, or all of them without `serial`. A pinned two-seat signing key can finish its match. Returns `{ txs }`. |
| `lock()` | None | Drops the local access and seat keys and invalidates room signers. Chain grants remain until expiry or revocation. |
| `grants(lobby)` | None | This account's access keys on chain. `current` marks the local one. |
| `status` | None | `none`, `locked` or `open`. |

`world` is `client.raw.predicted`. Call these from a click handler, then submit the result in order:

```js
const { txs } = await wallet.login({ world: client.raw.predicted });
for (const tx of txs) client.submit(tx);
```

`limits` defaults to `{ scopes: Scope.WALK | Scope.AVATAR | Scope.PLAY, minutes: 60, credits: 0, actions: 1000 }`. `Scope` also has `MAP` and `BOND`. `credits` caps what the key can move into a bond. `actions` caps its transactions and openings. Moves inside a match are free.

Errors carry `why`. The wallet uses `NoWallet`, `Exists`, `Locked`, `Expired`, `Cancelled`, `NotVerified`, `NoPrf`, `WrongPasskey` and `WrongChain`. The chain adds `Forbidden` (scope), `OverLimit`, `Expired` and `NoGrant`.

