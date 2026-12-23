// A passkey wallet. The passkey unlocks the account's root key, the root authorizes a short-lived
// access key on chain, and the access key signs everyday actions. No DOM here.
//
// The browser's own key store does all the cryptography. Neither private key is ever a readable
// value in this file: the root exists as AES-GCM ciphertext between approvals, and the access key
// is not extractable. Blood decides nonces, digests and limits.
import { DELEGATED, Scope, Tx, cat, name16, parseOpening, same, u32 } from './world.mjs';

const { subtle } = globalThis.crypto;
const text = new TextEncoder();
const random = (n) => crypto.getRandomValues(new Uint8Array(n));

export const LIMITS = { scopes: Scope.WALK | Scope.AVATAR | Scope.PLAY, minutes: 60, credits: 0, actions: 1000 };

/** The wallet refused. `why` is a short name, as in `Refused`. */
export class WalletError extends Error {
  constructor(why, cause) { super(why, { cause }); this.name = 'WalletError'; this.why = why; }
}

/** Whether this page can use passkeys, and if only its address is wrong, the one that works. */
export async function passkeySupport({ location, isSecureContext, PublicKeyCredential } = globalThis) {
  const { hostname, protocol, port, pathname } = location;
  if (/^[\d.]+$|^\[/.test(hostname)) {
    const local = hostname.startsWith('127.') || hostname === '[::1]';
    return { ok: false, why: 'NeedsDomain', ...(local && { url: `${protocol}//localhost${port && `:${port}`}${pathname}` }) };
  }
  if (!isSecureContext || !PublicKeyCredential) return { ok: false, why: 'Unsupported' };
  const can = await PublicKeyCredential.getClientCapabilities?.();
  return can?.['extension:prf'] === false ? { ok: false, why: 'NoPrf' } : { ok: true };
}

/** User presence and user verification, in the flags byte after the 32-byte relying party hash. */
const VERIFIED = 0b101;

/** The browser's passkeys. A passkey gives one secret per salt, and only after it verifies the user. */
export function passkeys(credentials = globalThis.navigator?.credentials) {
  const ask = async (f) => {
    let c;
    try { c = await f(); } catch (e) { throw new WalletError(e.name === 'NotAllowedError' || e.name === 'AbortError' ? 'Cancelled' : 'Unsupported', e); }
    if (!c) throw new WalletError('Cancelled');
    return c;
  };
  const verified = (data) => { if ((new Uint8Array(data)[32] & VERIFIED) !== VERIFIED) throw new WalletError('NotVerified'); };
  const secretOf = (c) => { const s = c.getClientExtensionResults().prf?.results?.first; return s ? new Uint8Array(s) : null; };
  return {
    /** Some authenticators return the secret at once. The rest need `unlock`, so a second prompt. */
    async create(name, salt) {
      const c = await ask(() => credentials.create({ publicKey: {
        rp: { name: 'Worldchain' }, user: { id: random(16), name, displayName: name }, challenge: random(32),
        pubKeyCredParams: [-7, -257].map((alg) => ({ type: 'public-key', alg })),
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        extensions: { prf: { eval: { first: salt } } },
      } }));
      verified(c.response.getAuthenticatorData());
      if (!c.getClientExtensionResults().prf?.enabled) throw new WalletError('NoPrf');
      return { credential: new Uint8Array(c.rawId), secret: secretOf(c) };
    },
    async unlock(credential, salt) {
      const c = await ask(() => credentials.get({ publicKey: {
        challenge: random(32), allowCredentials: [{ type: 'public-key', id: credential }], userVerification: 'required',
        extensions: { prf: { eval: { first: salt } } },
      } }));
      verified(c.response.authenticatorData);
      const secret = secretOf(c);
      if (!secret) throw new WalletError('NoPrf');
      return secret;
    },
  };
}

/** The AES key a passkey's secret opens. The secret is wiped here; nothing else may hold it. */
async function sealingKey(secret, { chain, salt }, uses) {
  if (secret.length < 32) throw new WalletError('NoPrf');
  const ikm = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  secret.fill(0);
  const info = cat(text.encode('worldchain root key 1\0'), chain);
  return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info }, ikm, { name: 'AES-GCM', length: 256 }, false, uses);
}

/** The ciphertext opens only for this chain, account and passkey. */
const cipher = ({ iv, chain, key, credential }) => ({ name: 'AES-GCM', iv, additionalData: cat(chain, key, credential) });
const sign = async (key, digest) => new Uint8Array(await subtle.sign('Ed25519', key, digest));
const publicKey = async (pair) => new Uint8Array(await subtle.exportKey('raw', pair.publicKey));

/** A plaintext seed, for `#auto` and headless tests only. It has the same members as `Wallet`. */
export class SeedSigner {
  constructor(engine, seed) { Object.assign(this, { engine, seed, key: engine.public(seed) }); }
  send(kind, body, { chain, world, submit }) {
    const nonce = kind === Tx.JOIN ? 0 : this.engine.rootPlan(chain, world(), this.key, [{ kind, body }])[0].nonce;
    submit(this.engine.signTx(this.seed, chain, kind, nonce, body));
  }
  open({ chain, world, opening, map }) { return { sig: this.engine.openSign(this.seed, chain, world, opening, map), serial: 0 }; }
  act(session, seat, action) { return this.engine.sessionAct(this.seed, session, seat, action); }
}

export class Wallet {
  #tail = Promise.resolve();
  #open = null; // What is public about the local access key. The key itself stays in the store.

  /**
   * @param {object} o
   * @param {import('./world.mjs').Engine} o.engine
   * @param {Uint8Array} o.chain The chain id. A wallet belongs to one chain.
   * @param {number} o.epochMs Turns minutes into blocks.
   * @param {{get, put, drop, once}} o.store Must keep `CryptoKey` values. `once(k, v)` keeps the first value.
   */
  constructor({ engine, chain, epochMs, store, authenticator = passkeys(), now = Date.now }) {
    Object.assign(this, { engine, chain, epochMs, store, authenticator, now, record: null });
  }

  async load() {
    this.record = await this.store.get('wallet') ?? null;
    if (this.record && !same(this.record.chain, this.chain)) throw new WalletError('WrongChain');
    this.#open = await this.store.get('access') ?? null;
    return this;
  }

  get key() { return this.record?.key ?? new Uint8Array(); }
  get status() { return !this.record ? 'none' : this.#open && this.now() < this.#open.until ? 'open' : 'locked'; }

  /** This account's access keys on chain. `current` marks the one this browser signs with. */
  grants(lobby) {
    const me = lobby.players.find((p) => same(p.key, this.key));
    return lobby.grants.filter((g) => g.account === me?.entity).map((g) => ({ ...g, current: Boolean(this.#open) && same(g.key, this.#open.key) }));
  }

  /** Makes the passkey and the root key, then joins with a first access key. */
  async create({ name, world, limits }) {
    const body = name16(name); // A bad name must fail before there is a passkey for it.
    if (await this.store.get('wallet')) throw new WalletError('Exists');
    const salt = random(32);
    const { credential, secret } = await this.authenticator.create(name, salt);
    const seal = await sealingKey(secret ?? await this.authenticator.unlock(credential, salt), { chain: this.chain, salt }, ['wrapKey', 'unwrapKey']);
    const pair = await subtle.generateKey('Ed25519', true, ['sign', 'verify']);
    const record = { chain: this.chain, key: await publicKey(pair), name, credential, salt, iv: random(12) };
    record.sealed = new Uint8Array(await subtle.wrapKey('pkcs8', pair.privateKey, seal, cipher(record)));
    const root = await this.#unseal(record, seal); // Proves the saved form opens before anyone relies on it.
    if (!same((await this.store.once('wallet', record)).key, record.key)) throw new WalletError('Exists');
    this.record = record;
    return { key: record.key, txs: await this.#enroll(root, world, [{ kind: Tx.JOIN, body }], limits) };
  }

  #exclusive(fn) {
    const locks = globalThis.navigator?.locks;
    return locks ? locks.request('worldchain-wallet', fn) : fn();
  }

  /** Replaces the local access key. Also rejoins if the first join was lost. */
  async login(options) { return this.#exclusive(() => this.#rotate(options)); }

  async #rotate({ world, limits }) {
    await this.load();
    const root = await this.#unlock();
    const lobby = this.engine.lobby(world);
    const old = this.grants(lobby).filter(g => this.record.issued?.some(k => same(k, g.key)));
    const steps = !lobby.players.some((p) => same(p.key, this.key)) ? [{ kind: Tx.JOIN, body: name16(this.record.name) }]
      : old.map(g => revocation(g.serial));
    return { txs: await this.#enroll(root, world, steps, limits) };
  }

  /** Signs any transactions with the root key. */
  async approve({ world, steps }) { return { txs: await this.#sign(await this.#unlock(), world, steps) }; }

  /** Revokes the access key granted under `serial`, or all of them. */
  async revoke({ world, serial = 0 }) {
    return this.#exclusive(async () => {
      await this.load();
      const out = await this.approve({ world, steps: [revocation(serial)] });
      if (serial === 0 || serial === this.record.serial) {
        this.#open = null;
        await this.store.drop('access');
      }
      return out;
    });
  }

  /** Forgets the local access key. It cannot be recovered, so its grant is useless from here on. */
  async lock() { return this.#exclusive(() => this.#forget()); }

  async #forget() {
    this.#open = null;
    await this.store.drop('access');
    await this.store.drop('seat');
  }

  // The signer's side.

  /** Signs and submits one at a time, because each nonce depends on the transaction before it. */
  send(kind, body, { chain, world, submit }) {
    const run = this.#tail.then(async () => {
      const { key, secret } = await this.#access(chain, true);
      const { nonce, digest } = this.engine.accessPlan(chain, world(), key, kind, body);
      await submit(this.engine.sealTx(kind | DELEGATED, key, nonce, body, await sign(secret, digest)));
    });
    this.#tail = run.catch(() => {});
    return run;
  }

  async open(options) { return this.#exclusive(() => this.#pin(options)); }

  async #pin({ chain, world, opening, map }) {
    const { key, secret } = await this.#access(chain, true);
    const { serial, digest } = this.engine.openPlan(chain, world, opening, map, key);
    // A grant can rotate after this offer is signed and before it lands.
    // Keep this seat usable across tabs. Explicit lock forgets both keys.
    const id = this.engine.openId(opening);
    const { height, leases } = this.engine.lobby(world);
    const seats = (await this.store.get('seat') ?? []).filter(s =>
      !same(s.id, id) && (s.validUntil >= height || leases.some(l => same(l.id, s.id))));
    seats.push({ key, secret, id, validUntil: parseOpening(opening).validUntil });
    await this.store.put('seat', seats);
    return { sig: await sign(secret, digest), serial };
  }

  /** Works past the key's expiry, since the chain pins a key for as long as its match lasts. */
  async act(session, seat, action) {
    const id = this.engine.openId(session.slice(0, 92));
    const seats = await this.store.get('seat') ?? [];
    const { key, secret } = seats.find(s => same(s.id, id)) ?? await this.#access(this.chain, false);
    return sign(secret, this.engine.actPlan(session, key, seat, action));
  }

  /** Reads the store every time, so locking one tab locks them all. */
  async #access(chain, fresh) {
    if (!this.record) throw new WalletError('NoWallet');
    if (!same(chain, this.chain)) throw new WalletError('WrongChain');
    const a = await this.store.get('access');
    if (!a) { this.#open = null; throw new WalletError('Locked'); }
    if (fresh && this.now() >= a.until) throw new WalletError('Expired');
    return a;
  }

  async #unlock() {
    if (!this.record) throw new WalletError('NoWallet');
    const { credential, salt } = this.record;
    return this.#unseal(this.record, await sealingKey(await this.authenticator.unlock(credential, salt), this.record, ['unwrapKey']));
  }

  async #unseal(record, seal) {
    try { return await subtle.unwrapKey('pkcs8', record.sealed, seal, cipher(record), 'Ed25519', false, ['sign']); } catch (e) { throw new WalletError('WrongPasskey', e); }
  }

  async #sign(root, world, steps) {
    const plans = this.engine.rootPlan(this.chain, world, this.key, steps);
    return Promise.all(plans.map(async ({ nonce, digest }, i) => this.engine.sealTx(steps[i].kind, this.key, nonce, steps[i].body, await sign(root, digest))));
  }

  /** Signs `before`, then the grant of a fresh access key, and keeps that key. */
  async #enroll(root, world, before, limits) {
    const { minutes, ...rest } = { ...LIMITS, ...limits };
    const pair = await subtle.generateKey('Ed25519', false, ['sign', 'verify']);
    const key = await publicKey(pair);
    const proof = await sign(pair.privateKey, this.engine.enrollDigest(this.chain, this.key, key));
    const blocks = Math.ceil(minutes * 60_000 / this.epochMs);
    const steps = [...before, { kind: Tx.AUTHORIZE, body: this.engine.authorizeBody(world, key, { ...rest, blocks }, proof) }];
    const serial = this.engine.rootPlan(this.chain, world, this.key, steps).at(-1).nonce;
    const txs = await this.#sign(root, world, steps);
    // Saved before anyone can submit the grant, so a reload cannot orphan it.
    // Remember which grants this browser owns even if the replacement never lands.
    const live = this.grants(this.engine.lobby(world));
    const issued = (this.record.issued ?? []).filter(k => live.some(g => same(g.key, k)));
    this.record = { ...this.record, serial, issued: [...issued, key] };
    await this.store.put('wallet', this.record);
    const until = this.now() + minutes * 60_000;
    const generation = (await this.store.get('access'))?.generation ?? random(32);
    await this.store.put('access', { key, secret: pair.privateKey, until, generation });
    this.#open = { key, until };
    return txs;
  }
}

const revocation = (serial) => ({ kind: Tx.REVOKE, body: u32(serial) });
