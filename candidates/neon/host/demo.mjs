// One-command runnable Worldchain loopback demo:
// Runs a 4-validator Streamlet cluster (or --single for N=1) + validating follower
// + Local-first Game Operator Hub + HTTP/WS API + Browser UI serving exact Blood world.wasm.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

import {
  BLOB_KIND, TX, ZERO64,
  Writer, Reader, toHex, fromHex, bytesEq,
  encodeTx, decodeTx, decodeWorld, decodeConsensusState,
  buildDefaultArenaMap, buildDefaultSprite,
} from "../web/codec.mjs";
import { WorldWasm } from "../web/wasm_client.mjs";
import { ValidatorCluster } from "./validator.mjs";
import { OperatorHub, serializeMatchState, serializeSignedTick } from "./hub.mjs";
import { WsServer } from "./ws.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

function makeSeed(tag) {
  const s = new Uint8Array(32);
  for (let i = 0; i < 32; i++) s[i] = (tag * 37 + i * 19 + 11) & 0xff;
  return s;
}

function serializeRoots(r) {
  return {
    entitiesRoot: toHex(r.entitiesRoot),
    componentsRoot: toHex(r.componentsRoot),
    resourcesRoot: toHex(r.resourcesRoot),
    systemsRoot: toHex(r.systemsRoot),
    placementRoot: toHex(r.placementRoot),
    blobsRoot: toHex(r.blobsRoot),
    channelsRoot: toHex(r.channelsRoot),
    eventRoot: toHex(r.eventRoot),
    stateRoot: toHex(r.stateRoot),
  };
}

function serializeWorld(w, roots) {
  const dec = new TextDecoder();
  return {
    resources: {
      chainId: toHex(w.res.chainId),
      genesisHash: toHex(w.res.genesisHash),
      wasmDigest: toHex(w.res.wasmDigest),
      height: Number(w.res.height),
      epoch: Number(w.res.epoch),
      challengeWindow: Number(w.res.challengeWindow),
      channelTimeout: Number(w.res.channelTimeout),
      initialCredits: Number(w.res.initialCredits),
      totalMintedCredits: Number(w.res.totalMintedCredits),
      burnedCredits: Number(w.res.burnedCredits),
    },
    roots: serializeRoots(roots),
    players: w.players.map((p) => ({
      entityId: Number(p.entityId),
      pubkey: toHex(p.pubkey),
      name: dec.decode(p.nameBytes),
      x: p.x,
      y: p.y,
      nonce: Number(p.nonce),
      credits: Number(p.credits),
      wins: p.wins,
      losses: p.losses,
      draws: p.draws,
      score: Number(p.score),
      spriteBlobId: Number(p.spriteBlobId),
      hasLock: p.hasLock,
      lockedChannel: toHex(p.lockedChannel),
    })),
    hubs: w.hubs.map((h) => ({
      entityId: Number(h.entityId),
      pubkey: toHex(h.pubkey),
      nonce: Number(h.nonce),
      bondBalance: Number(h.bondBalance),
      reservedBond: Number(h.reservedBond),
      settledCount: h.settledCount,
      faultCount: h.faultCount,
      cancelledCount: h.cancelledCount,
      reputation: Number(h.reputation),
    })),
    blobs: w.blobs.map((b) => ({
      blobId: Number(b.blobId),
      entityId: Number(b.entityId),
      kind: b.kind === BLOB_KIND.MAP ? "Map" : "Sprite",
      kindTag: b.kind,
      byteLen: b.byteLen,
      digest: toHex(b.digest),
      publisherEntity: Number(b.publisherEntity),
      committedHeight: Number(b.committedHeight),
    })),
    channels: w.channels.map((c) => ({
      channelId: toHex(c.channelId),
      entityId: Number(c.entityId),
      seat0: toHex(c.seat0),
      seat1: toHex(c.seat1),
      hub: toHex(c.hub),
      mapBlobId: Number(c.mapBlobId),
      stake: Number(c.stake),
      openHeight: Number(c.openHeight),
      deadlineHeight: Number(c.deadlineHeight),
      status: ["Open", "PendingSettle", "Settled", "Faulted", "TimedOut"][c.status] ?? "Unknown",
      statusCode: c.status,
      challengeUntil: Number(c.challengeUntil),
      winner: c.winner,
      score0: c.score0,
      score1: c.score1,
      finalTick: c.finalTick,
      logDigest: toHex(c.logDigest),
    })),
    events: w.events.map((e) => ({
      seq: e.seq,
      kind: e.kind,
      height: Number(e.height),
      entityId: Number(e.entityId),
      refId: toHex(e.refId),
      a: Number(e.a),
      b: Number(e.b),
    })),
  };
}

export async function startDemoServer({
  port = 8787,
  singleValidator = false,
  dataDir = null,
  challengeWindow = 4n,
  channelTimeout = 40n,
  maxTicks = 24,
  tickMs = 250,
  epochMs = 350,
} = {}) {
  const wasmPath = path.join(ROOT_DIR, "world.wasm");
  const wasmBytes = fs.readFileSync(wasmPath);
  const wasm = await WorldWasm.fromBytes(wasmBytes, { freshPerCall: false });

  const numVal = singleValidator ? 1 : 4;
  const valSeeds = [];
  const valPubs = [];
  for (let i = 0; i < numVal; i++) {
    const s = makeSeed(100 + i);
    valSeeds.push(s);
    valPubs.push(wasm.ed25519Public(s));
  }
  const hubSeed = makeSeed(200);
  const hubPub = wasm.ed25519Public(hubSeed);

  const genesisCfg = {
    networkSalt: wasm.sha256(new TextEncoder().encode("worldchain-neon-demo-v1")),
    wasmDigest: wasm.wasmDigest,
    validators: valPubs,
    challengeWindow,
    channelTimeout,
    initialCredits: 1000n,
  };

  const runDataDir = dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "worldchain-neon-"));
  const cluster = new ValidatorCluster({ wasm, genesisCfg, seeds: valSeeds, dataDir: runDataDir });
  const wsServer = new WsServer();
  const hub = new OperatorHub({ wasm, hubSeed, cluster, wsServer });

  // Seed Hub registration + default committed Arena Map (blob 1) + Avatar Sprites (blob 2 cyan, blob 3 amber)
  const chainId = cluster.chainId();
  const defaultMap = buildDefaultArenaMap(maxTicks);
  const defaultSprite0 = buildDefaultSprite([15, 23, 42, 56, 189, 248, 250, 204, 21, 248, 250, 252]);
  const defaultSprite1 = buildDefaultSprite([15, 23, 42, 251, 146, 60, 250, 204, 21, 248, 250, 252]);

  function signHubTx(tx) {
    const payload = wasm.signingPayloadTx(chainId, tx);
    return { ...tx, sig: wasm.ed25519Sign(hubSeed, payload) };
  }

  cluster.submitTx(signHubTx({ type: TX.REGISTER_HUB, pubkey: hubPub, nonce: 0n, bondAmount: 4000n, sig: ZERO64 }));
  cluster.stepEpoch();

  cluster.submitTx(signHubTx({
    type: TX.COMMIT_BLOB, pubkey: hubPub, nonce: 0n, kind: BLOB_KIND.MAP,
    byteLen: defaultMap.length, digest: wasm.sha256(defaultMap), sig: ZERO64,
  }));
  cluster.submitTx(signHubTx({
    type: TX.COMMIT_BLOB, pubkey: hubPub, nonce: 1n, kind: BLOB_KIND.SPRITE,
    byteLen: defaultSprite0.length, digest: wasm.sha256(defaultSprite0), sig: ZERO64,
  }));
  cluster.submitTx(signHubTx({
    type: TX.COMMIT_BLOB, pubkey: hubPub, nonce: 2n, kind: BLOB_KIND.SPRITE,
    byteLen: defaultSprite1.length, digest: wasm.sha256(defaultSprite1), sig: ZERO64,
  }));
  cluster.stepEpoch();
  // Step two more epochs so initial hub + blobs reach 3-chain finality immediately!
  cluster.stepEpoch();
  cluster.stepEpoch();

  hub.registerBlobBytes(1, BLOB_KIND.MAP, defaultMap);
  hub.registerBlobBytes(2, BLOB_KIND.SPRITE, defaultSprite0);
  hub.registerBlobBytes(3, BLOB_KIND.SPRITE, defaultSprite1);

  // Matchmaking handshake state for browser players over WebSocket
  const openQueue = []; // [{ pubkeyHex, ws, stake }]
  const pendingOpenHandshakes = new Map(); // handshakeId -> { tx, sig0Hex, sig1Hex, ws0, ws1 }
  let nextHandshakeId = 1;

  function broadcastWorld() {
    const w = cluster.nodes[0].headWorld();
    const roots = cluster.nodes[0].headRoots();
    const cs = cluster.nodes[0].state();
    wsServer.broadcast({
      type: "world_update",
      consensus: {
        epoch: Number(cs.currentEpoch),
        height: Number(cs.maxNotarizedHeight),
        finalizedHeight: Number(cs.finalizedHeight),
        finalizedHash: toHex(cs.finalizedHash),
        validators: cs.validators.length,
        halted: cs.halted,
        equivocations: cs.equivocations.length,
      },
      world: serializeWorld(w, roots),
    });
  }

  cluster.onBlockNotarized = () => {
    // Check if any newly opened channel needs a hub session started!
    const w = cluster.nodes[0].headWorld();
    for (const ch of w.channels) {
      const idHex = toHex(ch.channelId);
      if (ch.status === 0 && !hub.sessions.has(idHex) && hub.faultMode !== "offline") {
        hub.startSession({
          channelId: ch.channelId,
          seat0: ch.seat0,
          seat1: ch.seat1,
          mapBlobId: ch.mapBlobId,
          tickMs,
        });
      }
    }
    broadcastWorld();
  };

  wsServer.onConnection = (client) => {
    client.sendJson({ type: "hello", hubPubkey: toHex(hubPub), faultMode: hub.faultMode });
    broadcastWorld();

    client.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw);
        if (msg.type === "queue_match") {
          const pkHex = msg.pubkey;
          const stake = BigInt(msg.stake ?? 100);
          // Avoid duplicate entry
          const existing = openQueue.findIndex((q) => q.pubkeyHex === pkHex);
          if (existing >= 0) openQueue.splice(existing, 1);
          openQueue.push({ pubkeyHex: pkHex, ws: client, stake });
          client.sendJson({ type: "queued", position: openQueue.length });

          if (openQueue.length >= 2) {
            const p0 = openQueue.shift();
            const p1 = openQueue.shift();
            const w = cluster.nodes[0].headWorld();
            const r0 = w.players.find((p) => toHex(p.pubkey) === p0.pubkeyHex);
            const r1 = w.players.find((p) => toHex(p.pubkey) === p1.pubkeyHex);
            const hRec = w.hubs.find((h) => bytesEq(h.pubkey, hubPub));
            if (!r0 || !r1 || !hRec || r0.hasLock || r1.hasLock) {
              p0.ws.sendJson({ type: "error", message: "Players must be registered and unlocked" });
              p1.ws.sendJson({ type: "error", message: "Players must be registered and unlocked" });
              return;
            }
            const hid = `hs-${nextHandshakeId++}`;
            const openProposal = {
              type: TX.OPEN_CHANNEL,
              seat0: r0.pubkey,
              seat1: r1.pubkey,
              hub: hubPub,
              mapBlobId: 1n,
              stake: p0.stake,
              nonce0: r0.nonce,
              nonce1: r1.nonce,
              hubNonce: hRec.nonce,
              sig0: ZERO64,
              sig1: ZERO64,
              hubSig: ZERO64,
            };
            pendingOpenHandshakes.set(hid, {
              tx: openProposal,
              sig0: null,
              sig1: null,
              ws0: p0.ws,
              ws1: p1.ws,
            });
            const wire = {
              type: "open_channel_request",
              handshakeId: hid,
              seat0: toHex(r0.pubkey),
              seat1: toHex(r1.pubkey),
              hub: toHex(hubPub),
              mapBlobId: 1,
              stake: Number(p0.stake),
              nonce0: Number(r0.nonce),
              nonce1: Number(r1.nonce),
              hubNonce: Number(hRec.nonce),
            };
            p0.ws.sendJson({ ...wire, yourSeat: 0 });
            p1.ws.sendJson({ ...wire, yourSeat: 1 });
          }
        } else if (msg.type === "open_channel_sig") {
          const hs = pendingOpenHandshakes.get(msg.handshakeId);
          if (!hs) return;
          if (msg.seat === 0) hs.sig0 = fromHex(msg.sig);
          if (msg.seat === 1) hs.sig1 = fromHex(msg.sig);
          if (hs.sig0 && hs.sig1) {
            pendingOpenHandshakes.delete(msg.handshakeId);
            hs.tx.sig0 = hs.sig0;
            hs.tx.sig1 = hs.sig1;
            hs.tx.hubSig = hub.signOpenChannel(chainId, hs.tx);
            cluster.submitTx(hs.tx);
            cluster.stepEpoch();
          }
        } else if (msg.type === "player_input") {
          hub.submitPlayerInput({
            channelIdHex: msg.channelId,
            seat: msg.seat,
            tick: msg.tick,
            prevTickHashHex: msg.prevTickHash,
            action: msg.action,
            sigHex: msg.sig,
          });
        } else if (msg.type === "sync_channel") {
          const s = hub.sessions.get(msg.channelId);
          if (s) {
            const fromTick = Number(msg.fromTick ?? 0);
            for (const t of s.ticks) {
              if (t.tick > fromTick) {
                client.sendJson({
                  type: "hub_tick",
                  channelId: s.channelIdHex,
                  tick: serializeSignedTick(t),
                });
              }
            }
          }
        }
      } catch (err) {
        client.sendJson({ type: "error", message: err.message });
      }
    });
  };

  // Automatic Streamlet epoch driver so L1 progresses live (challenge windows, timeouts, finality).
  const epochTimer = epochMs > 0 ? setInterval(() => {
    try {
      const hasPendingTx = cluster.nodes.some((n) => n.mempool.length > 0);
      const w = cluster.nodes[0].headWorld();
      const hasActiveCh = w.channels.some((c) => c.status === 0 || c.status === 1);
      const cs = cluster.nodes[0].state();
      const unfinalized = cs.maxNotarizedHeight > cs.finalizedHeight;
      if (hasPendingTx || hasActiveCh || unfinalized) {
        cluster.stepEpoch();
      }
    } catch {
      // ignore
    }
  }, epochMs) : null;

  async function readBody(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return Buffer.concat(chunks);
  }

  const MIME = {
    ".html": "text/html; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".wasm": "application/wasm",
    ".json": "application/json",
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host ?? "127.0.0.1"}`);
    const p = url.pathname;

    const sendJson = (code, obj) => {
      res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(obj));
    };

    try {
      if (p === "/world.wasm") {
        res.writeHead(200, { "content-type": "application/wasm", "cache-control": "no-store" });
        res.end(wasmBytes);
        return;
      }

      if (p === "/api/manifest") {
        return sendJson(200, {
          chainId: toHex(chainId),
          wasmDigest: toHex(wasm.wasmDigest),
          hubPubkey: toHex(hubPub),
          validators: valPubs.map(toHex),
          challengeWindow: Number(challengeWindow),
          channelTimeout: Number(channelTimeout),
          initialCredits: Number(genesisCfg.initialCredits),
          faultMode: hub.faultMode,
        });
      }

      if (p === "/api/status") {
        const w = cluster.nodes[0].headWorld();
        const roots = cluster.nodes[0].headRoots();
        const cs = cluster.nodes[0].state();
        const fcs = cluster.follower.state();
        return sendJson(200, {
          faultMode: hub.faultMode,
          consensus: {
            epoch: Number(cs.currentEpoch),
            height: Number(cs.maxNotarizedHeight),
            finalizedHeight: Number(cs.finalizedHeight),
            finalizedHash: toHex(cs.finalizedHash),
            followerFinalizedHeight: Number(fcs.finalizedHeight),
            followerFinalizedHash: toHex(fcs.finalizedHash),
            validators: cs.validators.length,
            halted: cs.halted,
            equivocations: cs.equivocations.length,
          },
          world: serializeWorld(w, roots),
          sessions: Array.from(hub.sessions.values()).map((s) =>
            serializeMatchState(decodeMatchStateFromBuf(s.matchBytes), s.channelRoot)
          ),
        });
      }

      if (p.startsWith("/api/blobs/")) {
        const id = p.slice("/api/blobs/".length);
        const bytes = hub.getBlobBytes(id);
        if (!bytes) {
          res.writeHead(404);
          res.end("blob not found");
          return;
        }
        res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store" });
        res.end(Buffer.from(bytes));
        return;
      }

      if (p === "/api/tx" && req.method === "POST") {
        const raw = await readBody(req);
        const ct = req.headers["content-type"] ?? "";
        let txBytes;
        if (ct.includes("application/json")) {
          const j = JSON.parse(raw.toString("utf8"));
          txBytes = fromHex(j.txHex);
        } else {
          txBytes = new Uint8Array(raw);
        }
        const tx = decodeTx(new Reader(txBytes));
        cluster.submitTx(tx);
        cluster.stepEpoch();
        const w = cluster.nodes[0].headWorld();
        const roots = cluster.nodes[0].headRoots();
        return sendJson(200, { ok: true, height: Number(w.res.height), stateRoot: toHex(roots.stateRoot) });
      }

      if (p === "/api/consensus/step" && req.method === "POST") {
        const step = cluster.stepEpoch();
        const cs = cluster.nodes[0].state();
        return sendJson(200, {
          ok: true,
          epoch: Number(cs.currentEpoch),
          height: Number(cs.maxNotarizedHeight),
          finalizedHeight: Number(cs.finalizedHeight),
          leader: step ? step.leaderIdx : null,
        });
      }

      if (p === "/api/hub/fault" && req.method === "POST") {
        const body = JSON.parse((await readBody(req)).toString("utf8"));
        hub.faultMode = body.mode ?? "normal";
        wsServer.broadcast({ type: "hub_fault_mode", faultMode: hub.faultMode });
        return sendJson(200, { ok: true, faultMode: hub.faultMode });
      }

      // Static web UI files under web/
      const rel = p === "/" ? "index.html" : p.replace(/^\/+/, "");
      const safePath = path.resolve(ROOT_DIR, "web", rel);
      if (!safePath.startsWith(path.join(ROOT_DIR, "web")) || !fs.existsSync(safePath)) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const ext = path.extname(safePath);
      res.writeHead(200, { "content-type": MIME[ext] ?? "application/octet-stream", "cache-control": "no-store" });
      res.end(fs.readFileSync(safePath));
    } catch (err) {
      sendJson(400, { ok: false, error: err.message, code: err.code ?? null });
    }
  });

  wsServer.attach(server);

  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const actualPort = server.address().port;

  return {
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    server,
    cluster,
    hub,
    wasm,
    dataDir: runDataDir,
    async close() {
      if (epochTimer) clearInterval(epochTimer);
      hub.stopAllTimers();
      for (const c of wsServer.clients) c.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

import { decodeMatchState as decodeMatchStateFromBuf } from "../web/codec.mjs";

// Run directly from CLI
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const portIdx = args.indexOf("--port");
  const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 8787;
  const single = args.includes("--single");
  const dataIdx = args.indexOf("--data-dir");
  const dataDir = dataIdx >= 0 ? args[dataIdx + 1] : null;

  const demo = await startDemoServer({ port, singleValidator: single, dataDir });
  console.log(`Worldchain (Anomaly Blood 0.0.19 WASM · Neon) running at ${demo.url}`);
  console.log(`  Player 0: ${demo.url}/?seat=0`);
  console.log(`  Player 1: ${demo.url}/?seat=1`);
  console.log(`  Mode:     ${single ? "1-validator dev" : "4-validator Streamlet (f=1, quorum=3) + follower"}`);
  console.log(`  WASM:     sha256=${toHex(demo.wasm.wasmDigest)}`);
  console.log(`  Journals: ${demo.dataDir}`);

  const shutdown = async () => {
    await demo.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
