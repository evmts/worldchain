# Worldchain private playtest

The game, wallet rules, channels and consensus all run in the genesis-pinned Blood engine. The public testnet is still gated. Use disposable accounts and play credits. Do not start an existing data directory against a different engine.

## Cloudflare

A Worker serves the arcade and the matching WASM artifact. Four SQLite Durable Objects vote, one per identity. A fifth object runs the operator and its own nonvoting verifier. They use [private object bindings](https://developers.cloudflare.com/durable-objects/api/namespace/). A browser can submit a transaction or request history directly at each of the four same-origin paths `/v/0` through `/v/3`. Only internal RPC carries peer votes. The hub streams signed ticks and finalized certificates. Clients verify the stream locally.

The default region hints are western and eastern North America, western Europe and Asia Pacific. [Cloudflare controls placement](https://developers.cloudflare.com/durable-objects/reference/data-location/). Hints cannot establish geographic separation. A single Cloudflare account and deployment can control all five objects. Use independently administered operators for a separate trust domain.

Each object generates its own key once and exchanges only public keys. It stores the initial genesis, voting state and finalized history locally. One [SQLite transaction](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) commits a new vote record and its finalized blocks before the host emits messages. Signed match data survives a process restart. Unsigned matchmaking requests may need to be repeated. An [alarm](https://developers.cloudflare.com/durable-objects/api/alarms/) advances the clock between requests. Slow delivery slows the game. Long playtests consume request, duration and storage budgets.

On each object, `/health` and `/view` report `alarmFailures`, the number of failed alarm writes since that object instance started. The counter resets on eviction or restart. It contains no storage error details. If it rises, check storage availability and whether the chain continues to advance. The next scheduling opportunity can retry a failed write without disturbing a newer alarm.

### Run a disposable network

Use Node 26, OpenSSL 3, and the browser dependencies in the [README](../README.md). The two local commands fetch `workerd` 1.20261019.1, the runtime inside Wrangler 4.151.2. Only a deployment needs Wrangler.

```sh
npm ci
npx playwright-core install --only-shell chromium webkit
npm run cloud:local
```

Open `http://localhost:8787/`. The local command permits only loopback hosts to skip the invitation prompt. Set `PORT` to use another port. State stays in `.wrangler/state`. Use a fresh local storage directory when changing the engine. Keep the network private. Never expose a development server through a tunnel.

Run `npm run cloud:test` separately for a new isolated network. The test uses port 24696. It checks the invitation over HTTPS with a short-lived local certificate, then runs a game over loopback HTTP using two Chromium profiles and virtual passkeys. A publisher deploys a new cartridge and copies its link. A phone-width profile rejects an altered digest, opens the verified release and joins the match. The test kills and restarts the runtime after signed ticks, resumes the match and compares all seven state roots. It removes the test network afterwards. This is separate from [physical phone qualification](mobile.md).

[tools/workerd.mjs](../tools/workerd.mjs) builds the runtime's configuration from `wrangler.jsonc` and refuses settings that it does not know. It runs the source modules without a bundler and keeps Wrangler's storage layout, so `npx wrangler@4.151.2 dev --local --var LOCAL:true --ip 127.0.0.1` opens the same network. Before a deployment, also run the network test on Wrangler's bundle with `npx --package=wrangler@4.151.2 -- sh -c 'WRANGLER_CLI=$(command -v wrangler) node test/cloud-local.mjs'`. When you change the Wrangler version, change `workerd` to the version it depends on. If you deploy, save a second download of the runtime: `node cloud/stage.mjs && npx --package=wrangler@4.151.2 -- node tools/workerd.mjs` uses the copy that Wrangler installed.

### Host an invitation-only playtest

1. Confirm the Cloudflare account, Worker name and budget. Pick a fresh network name before the first deployment. Keep the hostname stable for passkeys. Run `npm run cloud:check` to stage the allowlisted assets and check the upload without publishing.
2. For the initial deployment run `npm run cloud:deploy`. Without a password every hosted request returns 401. Set a high-entropy, unique invitation password using `npx wrangler@4.151.2 secret put PLAYTEST_PASSWORD` at the trusted terminal. Never put the password in source, a URL or an issue. Only the Worker checks it. The Worker removes credentials before forwarding.
3. Open the HTTPS site as `player`. Inspect `/info` and all five `/health` responses. Check the installed artifact against the release hash. Record the chain ID and publish the trusted origin and chain pin together. The first deployment creates a new chain on first use. An invitation grants access to the entire lab, including creating games and using its finite player slots.
4. Verify a two-device game with an independent connection. For a disposable scripted smoke test, the browser harness reads the invitation from the process environment. Run `node test/cloud-play.mjs 'https://YOUR-HOST/#chain=YOUR-CHAIN-ID'`. It creates two players and one release. It never restarts the hosted network.
5. Before expanding access, check `height`, `hash`, `state`, queue depth and RPC errors on all five objects. Compare states at the same height. A rise in the hub’s `syncWaits` means clients are seeing finalized blocks before the hub. Queue and signature submissions return HTTP 425 while the operator catches up to the client’s requested height. A dormant hub may be one probe behind. Test a real region outage, long-running storage growth and independent recovery. To suspend hosted access, remove the invitation secret. Stop traffic before any maintenance.

Changing the engine requires a fresh network today. Do not change `NETWORK`, restore old signing state, or clear the object namespace to recover a stalled network. A restored signer may repeat a vote at an earlier height. Preserve evidence and retire the affected identity. Existing clients need to keep the old build and history to replay their games.

## Independent HTTPS operators

The standalone path uses the same engine. The local `host/demo.mjs` stays on loopback. For the distributed CLI, each operator uses its own computer, DNS name, valid TLS certificate, durable local disk and the same verified checkout.

```sh
node host/devnet.mjs keygen data-v0 v0 https://v0.example.org:7443
```

Repeat locally on the respective hosts with roles `v1`, `v2`, `v3` and `hub`. Exchange only each directory's `public.json`. Verify keys and origins with their owners. The coordinator collects the five records.

```sh
node host/devnet.mjs manifest network.json v0.json v1.json v2.json v3.json hub.json
```

The printed chain ID commits to the engine, keys, initial balances and roster of endpoints. Distribute the public manifest and verify this pin independently. Each operator binds its directory once. Use the same pin on every restart.

```sh
node host/devnet.mjs init data-v0 network.json "$CHAIN_ID"
node host/devnet.mjs start data-v0 "$CHAIN_ID" fullchain.pem private.key 192.0.2.10
```

Replace the example IP with a local interface address. The default bind address is loopback. Wildcard binds are refused. Only the hub origin is allowed for browser traffic. For an internal CA, set [NODE_EXTRA_CA_CERTS](https://nodejs.org/api/cli.html#node_extra_ca_certsfile) before launch and arrange browser trust separately. HTTPS authenticates the destination. This profile still accepts public protocol messages. Restrict ingress to the lab, limit requests upstream and keep it separate from production credentials.

One writer owns a signer directory. The startup lock protects a local directory only. Keep private keys and the current vote record together. Never duplicate a live signer. One offline voter leaves a quorum of three. Two offline voters stop progress. Rejoin with the original directory, then compare `/view` and `/health` with the other nodes.

The playtest gives the hub 10,000 disposable credits and bonds 5,000. Each lease reserves 100 through its challenge window, permitting at most 50 outstanding leases with that balance. The original demo still bonds 500. The 256-player and 64-map limits remain. The [congestion policy](simplex.md) preserves space for settlements and disputes. A dependent settlement can still delay later witnesses. This release has no permissionless operator market or economic security claim.
