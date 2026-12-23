# Worldchain Arcade

## Connect

Start `node host/demo.mjs data-v3` and open [localhost](http://localhost:7100/). The four validators and one operator are separate processes. The app checks genesis and the engine hash, follows consensus itself, then verifies each downloaded game. The displayed height is finalized. The operator can withhold bytes.

**Network** lists the [verification starting point](mobile.md#sync-choices) and shows the chain ID, tip, finalized state and operator record. To switch, enter another trusted hub URL and its expected chain ID. This opens the other origin in a separate tab, with a different wallet store. Match the printed ID through an independent channel. Anyone serving the app can replace the JavaScript that performs verification. The included host listens only on loopback.

After one successful online installation, the browser caches the app, genesis and engine. Games and drafts live in IndexedDB. Turn off the hub, reload and try **Create**, **Playtest** or a cached game's **Practice** button. Live matches and deployment need connectivity.

## Make a game

1. Choose **Create** and start from a template. Give your release a name and version. Each release has its own immutable digest. Names and version numbers can repeat.
2. Pick a tile and paint the board. Drag for one undo step. Keyboard users can focus the board, move with the arrow keys and press Space. Moving a start replaces its old tile.
3. Set movement, collision and scoring rules. Check the warnings and **Playtest** against the Blood bot. Drag the replay slider to see a previous frame.
4. **Export WASM** downloads a self-contained game. **Import WASM** validates before loading. A compatible module with no editor metadata opens read-only. You can still playtest or deploy the original file.
5. Set up your [wallet](wallet.md). **Deploy game** sends public bytes to the hub, reads them back, and requests a signed publication. Anyone with the content hash can read an uploaded game even if you decline the subsequent signature. By default a game publication needs its own passkey prompt. The optional publishing scope lets an access key approve it.
6. Look for a finalized game number. Stopping the wait lets you use the editor while a submitted transaction may still finalize. Retrying the same finalized release restores missing content without a new transaction.

The editor keeps one draft for this chain and origin. Export it before changing templates. A passkey needs its encrypted record in this browser. Never clear storage unless you can lose that identity.

## Play

Choose the same game number on two profiles, or use **Copy link** on a game's card to share a link of the form `#chain=<chain-id>&map=<id>&digest=<digest>`. Opening a share link pins the chain ID, waits for finality, verifies the on-chain map row and downloaded bytes against the pinned digest, and opens that game without joining or signing automatically. If the browser cannot write to the clipboard, the page shows a selected link field for manual copy.

Join with different names and choose **Find match**. Verify the publisher and digest under **Release details**. Use the arrow keys, WASD or touch controls. A signed opening can still finalize after you leave a queue. Losing your connection during a match triggers catch-up from the hub. Reloading restores the signed session. Only the confirmed timeline enters settlement.

Open a third profile and choose **Watch match**. The spectator verifies each signed tick before rendering. The hub keeps the last 64 public transcripts in memory after settlement. A restart drops that cache. An incomplete replay is labeled. The replay slider on your own match pauses the view while the live game continues. **Live** returns to the latest prediction.

Try the **Network** simulator with a delay of 220 ms and every fourth tick dropped. It affects this player's incoming hub ticks only. Watch the confirmed tick, predicted tick, corrections and replay depth. The underlying [rollback engine](rollback.md) keeps at most eight predicted ticks.

**Pong** and **Sky Steps** are local physics examples. Move the paddle with up and down. In Sky Steps use left and right, and press up to jump. They use the [physics SDK](physics.md). The network cartridge format currently runs two-player grid games.

## Command line and SDK

```sh
node host/studio.mjs new game.json 2
node host/studio.mjs build game.json
node host/studio.mjs test game.wasm
node host/studio.mjs dev data-arcade
```

In a second terminal, set `CHAIN` to the 64-character ID printed at startup.

```sh
node host/studio.mjs deploy game.wasm http://localhost:7100 "$CHAIN"
```

Open the printed link, choose **Import shared game**, verify the digest, and sign with **Deploy game**. The URL fragment contains a public cartridge. The CLI cannot authorize a transaction and never asks for a key file.

The [SDK](../API.md) has [TypeScript declarations](../web/studio.d.mts). The browser, command line, operator and validators share a Blood interpreter inside the pinned WASM. A cartridge gets no network, storage, clock, private keys or host imports. Use `trace` to inspect the table changes made by each game system.
