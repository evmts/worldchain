// Browser client running the EXACT SAME Anomaly Blood world.wasm as validators & hub.
// Handles: IndexedDB persistence, SHA-256 external blob verification + sprite fallback,
// Tevm-MUD local optimistic prediction overlay, hub-tick reconciliation, freeze-on-fault,
// direct hub-bypass settlement, and live 8-root StateRoots inspection.

import {
  ACT, BLOB_KIND, COMP, FAULT, PLACEMENT, SYS, TX, ZERO64,
  Writer, toHex, fromHex, bytesEq, encodeTx, encodeSignedTick, encodeTickLog,
  decodeMatchState, decodeSpriteBytes,
} from "./codec.mjs";
import { WorldWasm } from "./wasm_client.mjs";

const params = new URLSearchParams(location.search);
const seatHint = params.get("seat") ?? "0";
const storageKey = `wc-neon-seat-${seatHint}`;

// --- IndexedDB local-first persistence ---
function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("worldchain-neon-v1", 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains("kv")) {
        req.result.createObjectStore("kv");
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("kv", "readonly");
    const req = tx.objectStore("kv").get(key);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key, val) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("kv", "readwrite");
    tx.objectStore("kv").put(val, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// --- Client state (Local placement: camera, optimistic overlay, sprite cache, UI state) ---
const app = {
  wasm: null,
  manifest: null,
  seed: null,
  pubkey: null,
  pubkeyHex: null,
  world: null,
  consensus: null,
  ws: null,
  spriteCache: new Map(), // blobId -> { ok: bool, sprite?: decoded, reason?: string }
  // Active channel state (confirmed by hub + Blood world.wasm)
  channel: null, // { channelIdHex, seat, mapBytes, confirmedBytes, confirmedRoot, ticks, tickMapByNum, frozen, freezeReason, faultEvidence }
  // Local-only Tevm-MUD optimistic overlay (predicted ahead of hub tick ack!)
  overlay: null, // { predictedBytes, pendingAction, baseTick }
  lastPlacementResult: null,
  logs: [],
};

const $ = (id) => document.getElementById(id);

function log(msg) {
  const ts = new Date().toISOString().slice(11, 19);
  app.logs.push(`[${ts}] ${msg}`);
  if (app.logs.length > 80) app.logs.shift();
  $("logBox").textContent = app.logs.join("\n");
  $("logBox").scrollTop = $("logBox").scrollHeight;
}

function defaultSeedForSeat(hint) {
  const s = new Uint8Array(32);
  const tag = (Number(hint) || 0) + 50;
  for (let i = 0; i < 32; i++) s[i] = (tag * 43 + i * 29 + 3) & 0xff;
  return s;
}

async function loadOrCreateIdentity() {
  const saved = await idbGet(`${storageKey}:identity`);
  if (saved && saved.seedHex) {
    app.seed = fromHex(saved.seedHex);
  } else {
    app.seed = defaultSeedForSeat(seatHint);
    await idbSet(`${storageKey}:identity`, { seedHex: toHex(app.seed) });
  }
  app.pubkey = app.wasm.ed25519Public(app.seed);
  app.pubkeyHex = toHex(app.pubkey);
  $("playerName").value = `Seat${seatHint}`;
}

async function persistChannelToIdb() {
  if (!app.channel || !app.manifest) return;
  await idbSet(`${storageKey}:channel`, {
    chainIdHex: app.manifest.chainId,
    channelIdHex: app.channel.channelIdHex,
    seat: app.channel.seat,
    seat0Hex: toHex(app.channel.seat0),
    seat1Hex: toHex(app.channel.seat1),
    hubHex: toHex(app.channel.hub),
    mapHex: toHex(app.channel.mapBytes),
    ticks: app.channel.ticks.map((t) => ({
      tick: t.tick,
      prevTickHash: toHex(t.prevTickHash),
      p0Action: t.p0Action,
      p0HasSig: t.p0HasSig,
      p0Sig: toHex(t.p0Sig),
      p1Action: t.p1Action,
      p1HasSig: t.p1HasSig,
      p1Sig: toHex(t.p1Sig),
      claimedChannelRoot: toHex(t.claimedChannelRoot),
      hubSig: toHex(t.hubSig),
    })),
    frozen: app.channel.frozen,
    freezeReason: app.channel.freezeReason,
  });
}

async function restoreChannelFromIdb() {
  const saved = await idbGet(`${storageKey}:channel`);
  if (!saved || !saved.channelIdHex || saved.chainIdHex !== app.manifest.chainId) return;
  try {
    const chainId = fromHex(app.manifest.chainId);
    const channelId = fromHex(saved.channelIdHex);
    const seat0 = fromHex(saved.seat0Hex);
    const seat1 = fromHex(saved.seat1Hex);
    const hub = fromHex(saved.hubHex);
    const mapBytes = fromHex(saved.mapHex);
    const ticks = saved.ticks.map(deserializeSignedTick);
    const tickLogBytes = encodeTickLog(ticks);
    // Replay every saved tick from scratch through Blood world.wasm on page reload!
    const replayed = app.wasm.channelReplay(chainId, channelId, seat0, seat1, hub, mapBytes, tickLogBytes);
    const root = app.wasm.channelRoot(replayed.matchBytes);
    const tickMapByNum = new Map();
    for (const t of ticks) tickMapByNum.set(t.tick, t);
    app.channel = {
      channelId,
      channelIdHex: saved.channelIdHex,
      seat: saved.seat,
      seat0,
      seat1,
      hub,
      mapBytes,
      confirmedBytes: replayed.matchBytes,
      confirmedRoot: root,
      ticks,
      tickMapByNum,
      frozen: Boolean(saved.frozen),
      freezeReason: saved.freezeReason ?? null,
      faultEvidence: null,
    };
    app.overlay = null;
    log(`Restored channel ${saved.channelIdHex.slice(0, 10)} from IndexedDB (${ticks.length} ticks verified in Blood WASM)`);
    renderMatch();
  } catch (err) {
    log(`IndexedDB channel restore skipped: ${err.message}`);
  }
}

function deserializeSignedTick(t) {
  return {
    tick: t.tick,
    prevTickHash: fromHex(t.prevTickHash),
    p0Action: t.p0Action,
    p0HasSig: t.p0HasSig,
    p0Sig: fromHex(t.p0Sig),
    p1Action: t.p1Action,
    p1HasSig: t.p1HasSig,
    p1Sig: fromHex(t.p1Sig),
    claimedChannelRoot: fromHex(t.claimedChannelRoot),
    hubSig: fromHex(t.hubSig),
  };
}

async function fetchAndVerifyBlob(blobMeta) {
  try {
    const resp = await fetch(`/api/blobs/${blobMeta.blobId}`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const bytes = new Uint8Array(await resp.arrayBuffer());
    app.wasm.verifyBlob(blobMeta.kindTag, blobMeta.byteLen, fromHex(blobMeta.digest), bytes);
    return { ok: true, bytes };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

async function refreshSprites() {
  if (!app.world) return;
  let anyFallback = false;
  let anyVerified = false;
  for (const b of app.world.blobs) {
    if (b.kindTag !== BLOB_KIND.SPRITE) continue;
    const res = await fetchAndVerifyBlob(b);
    if (res.ok) {
      app.spriteCache.set(b.blobId, { ok: true, sprite: decodeSpriteBytes(res.bytes) });
      anyVerified = true;
    } else {
      app.spriteCache.set(b.blobId, { ok: false, reason: res.reason });
      anyFallback = true;
    }
  }
  const el = document.querySelector('[data-testid="sprite-status"]');
  if (anyFallback) {
    el.textContent = "Sprite: FALLBACK (digest mismatch)";
    el.style.color = "#facc15";
  } else if (anyVerified) {
    el.textContent = "Sprite: SHA-256 verified";
    el.style.color = "#4ade80";
  }
  renderLobby();
}

async function submitSignedTx(tx) {
  const chainId = fromHex(app.manifest.chainId);
  const payload = app.wasm.signingPayloadTx(chainId, tx);
  tx.sig = app.wasm.ed25519Sign(app.seed, payload);
  const raw = encodeTx(tx).finish();
  const resp = await fetch("/api/tx", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ txHex: toHex(raw) }),
  });
  const data = await resp.json();
  if (!resp.ok || !data.ok) {
    throw new Error(data.error ?? "tx failed");
  }
  return data;
}

function myPlayerRecord() {
  if (!app.world) return null;
  return app.world.players.find((p) => p.pubkey === app.pubkeyHex) ?? null;
}

async function registerPlayer() {
  try {
    const spriteId = Number(seatHint) === 1 ? 3n : 2n;
    const name = $("playerName").value.trim() || `Seat${seatHint}`;
    await submitSignedTx({
      type: TX.REGISTER_PLAYER,
      pubkey: app.pubkey,
      name,
      spriteBlobId: spriteId,
      sig: ZERO64,
    });
    log(`Registered player "${name}" (${app.pubkeyHex.slice(0, 10)}…) with sprite #${spriteId}`);
  } catch (err) {
    log(`Register error: ${err.message}`);
  }
}

async function lobbyMove(dx, dy) {
  const me = myPlayerRecord();
  if (!me) return log("Join lobby first");
  try {
    await submitSignedTx({
      type: TX.LOBBY_MOVE,
      pubkey: app.pubkey,
      nonce: BigInt(me.nonce),
      dx,
      dy,
      spriteBlobId: 0n,
      sig: ZERO64,
    });
  } catch (err) {
    log(`LobbyMove rejected by Blood L1: ${err.message}`);
  }
}

async function queueMatch() {
  const me = myPlayerRecord();
  if (!me) {
    await registerPlayer();
  }
  if (!app.ws || app.ws.readyState !== WebSocket.OPEN) {
    log("WebSocket not connected");
    return;
  }
  app.ws.send(JSON.stringify({ type: "queue_match", pubkey: app.pubkeyHex, stake: 100 }));
  log("Queued for Gem Rush match on local-first hub…");
}

async function handleOpenChannelRequest(msg) {
  // CRITICAL SECURITY CHECK: Verify external map bytes against on-chain Committed SHA-256 BEFORE signing OpenChannel!
  const mapMeta = app.world?.blobs.find((b) => b.blobId === msg.mapBlobId);
  if (!mapMeta) {
    log("BAD MAP REFUSED: map metadata not found on chain");
    showFreeze("BAD MAP REFUSED: map metadata missing on chain");
    return;
  }
  const verified = await fetchAndVerifyBlob(mapMeta);
  if (!verified.ok) {
    log(`BAD MAP REFUSED: refused to sign OpenChannel (${verified.reason})`);
    showFreeze(`BAD MAP REFUSED: ${verified.reason}`);
    return;
  }
  hideFreeze();
  const chainId = fromHex(app.manifest.chainId);
  const openTx = {
    type: TX.OPEN_CHANNEL,
    seat0: fromHex(msg.seat0),
    seat1: fromHex(msg.seat1),
    hub: fromHex(msg.hub),
    mapBlobId: BigInt(msg.mapBlobId),
    stake: BigInt(msg.stake),
    nonce0: BigInt(msg.nonce0),
    nonce1: BigInt(msg.nonce1),
    hubNonce: BigInt(msg.hubNonce),
    sig0: ZERO64,
    sig1: ZERO64,
    hubSig: ZERO64,
  };
  const payload = app.wasm.signingPayloadTx(chainId, openTx);
  const sig = app.wasm.ed25519Sign(app.seed, payload);
  app._pendingMapBytes = verified.bytes;
  app.ws.send(JSON.stringify({
    type: "open_channel_sig",
    handshakeId: msg.handshakeId,
    seat: msg.yourSeat,
    sig: toHex(sig),
  }));
  log(`Verified map #${msg.mapBlobId} SHA-256 and signed OpenChannel (seat ${msg.yourSeat})`);
}

async function handleChannelStarted(msg) {
  const isS0 = msg.seat0 === app.pubkeyHex;
  const isS1 = msg.seat1 === app.pubkeyHex;
  if (!isS0 && !isS1) return;
  const seat = isS0 ? 0 : 1;
  const mapMeta = app.world?.blobs.find((b) => b.blobId === Number(msg.mapBlobId));
  let mapBytes = app._pendingMapBytes;
  if (!mapBytes && mapMeta) {
    const res = await fetchAndVerifyBlob(mapMeta);
    if (!res.ok) return showFreeze(`Map verification failed: ${res.reason}`);
    mapBytes = res.bytes;
  }
  const channelId = fromHex(msg.channelId);
  const seat0 = fromHex(msg.seat0);
  const seat1 = fromHex(msg.seat1);
  const hub = fromHex(app.manifest.hubPubkey);
  const init = app.wasm.channelInit(channelId, seat0, seat1, hub, mapBytes);
  app.channel = {
    channelId,
    channelIdHex: msg.channelId,
    seat,
    seat0,
    seat1,
    hub,
    mapBytes,
    confirmedBytes: init.matchBytes,
    confirmedRoot: init.channelRoot,
    ticks: [],
    tickMapByNum: new Map(),
    frozen: false,
    freezeReason: null,
    faultEvidence: null,
  };
  app.overlay = null;
  hideFreeze();
  await persistChannelToIdb();
  log(`Channel ${msg.channelId.slice(0, 10)} opened! Playing seat ${seat} via Blood world.wasm`);
  renderMatch();
}

async function sendMatchAction(action) {
  if (!app.channel || app.channel.frozen) return;
  const st = decodeMatchState(app.channel.confirmedBytes);
  if (st.finished) return;

  // 1. Tevm-MUD Local Optimistic Overlay: execute exact Blood rules locally immediately!
  const p0Act = app.channel.seat === 0 ? action : ACT.STAY;
  const p1Act = app.channel.seat === 1 ? action : ACT.STAY;
  try {
    const pred = app.wasm.channelStep(app.channel.confirmedBytes, p0Act, p1Act);
    app.overlay = { predictedBytes: pred.matchBytes, pendingAction: action, baseTick: st.tick };
  } catch {
    // ignore
  }

  // 2. Sign tick-anchored PlayerInput via Blood world.wasm and send to hub!
  const nextTick = st.tick + 1;
  const chainId = fromHex(app.manifest.chainId);
  const payload = app.wasm.signingPayloadPlayerInput(
    chainId, app.channel.channelId, nextTick, st.prevTickHash, app.channel.seat, action
  );
  const sig = app.wasm.ed25519Sign(app.seed, payload);
  app.ws.send(JSON.stringify({
    type: "player_input",
    channelId: app.channel.channelIdHex,
    seat: app.channel.seat,
    tick: nextTick,
    prevTickHash: toHex(st.prevTickHash),
    action,
    sig: toHex(sig),
  }));
  renderMatch();
}

async function handleHubTick(msg) {
  if (!app.channel || msg.channelId !== app.channel.channelIdHex) return;
  const t = deserializeSignedTick(msg.tick);

  // Equivocation detection: did the hub sign two different payloads for the SAME tick?
  const existing = app.channel.tickMapByNum.get(t.tick);
  if (existing) {
    const same =
      bytesEq(existing.prevTickHash, t.prevTickHash) &&
      existing.p0Action === t.p0Action &&
      existing.p1Action === t.p1Action &&
      bytesEq(existing.claimedChannelRoot, t.claimedChannelRoot);
    if (!same) {
      // Build canonical Equivocation fault proof!
      const w = new Writer(280);
      for (const x of [existing, t]) {
        w.u16(x.tick);
        w.fixed(x.prevTickHash, 32);
        w.u8(x.p0Action);
        w.u8(x.p1Action);
        w.fixed(x.claimedChannelRoot, 32);
        w.fixed(x.hubSig, 64);
      }
      app.channel.frozen = true;
      app.channel.freezeReason = `HUB EQUIVOCATION DETECTED AT TICK ${t.tick}! Play frozen.`;
      app.channel.faultEvidence = { kind: FAULT.EQUIVOCATION, proofBytes: w.finish() };
      showFreeze(app.channel.freezeReason);
      log(app.channel.freezeReason);
      await persistChannelToIdb();
      renderMatch();
    }
    return;
  }

  // Verify hub-signed tick strictly in Blood world.wasm BEFORE persisting!
  const chainId = fromHex(app.manifest.chainId);
  try {
    const res = app.wasm.channelVerifyTick(chainId, app.channel.confirmedBytes, t);
    app.channel.confirmedBytes = res.matchBytes;
    app.channel.confirmedRoot = res.channelRoot;
    app.channel.ticks.push(t);
    app.channel.tickMapByNum.set(t.tick, t);
    // Reconcile local optimistic overlay!
    if (app.overlay && app.overlay.baseTick < t.tick) {
      app.overlay = null;
    }
    await persistChannelToIdb();
    renderMatch();
  } catch (err) {
    // Bad transition detected — freeze play and assemble BadTransition fault proof!
    const prefixBytes = encodeTickLog(app.channel.ticks);
    const w = new Writer(512 + prefixBytes.length);
    w.vec(app.channel.mapBytes);
    w.vec(prefixBytes);
    encodeSignedTick(t, w);
    app.channel.frozen = true;
    app.channel.freezeReason = `HUB BAD TRANSITION AT TICK ${t.tick} (${err.message})! Play frozen.`;
    app.channel.faultEvidence = { kind: FAULT.BAD_TRANSITION, proofBytes: w.finish() };
    showFreeze(app.channel.freezeReason);
    log(app.channel.freezeReason);
    await persistChannelToIdb();
    renderMatch();
  }
}

async function submitDirectSettlement() {
  if (!app.channel) return;
  const me = myPlayerRecord();
  if (!me) return;
  try {
    const tickLogBytes = encodeTickLog(app.channel.ticks);
    const res = await submitSignedTx({
      type: TX.SUBMIT_SETTLEMENT,
      submitter: app.pubkey,
      nonce: BigInt(me.nonce),
      channelId: app.channel.channelId,
      mapBytes: app.channel.mapBytes,
      tickLogBytes,
      sig: ZERO64,
    });
    log(`Direct L1 SubmitSettlement accepted at height ${res.height}! (Bypassed hub)`);
  } catch (err) {
    log(`Direct settlement error: ${err.message}`);
  }
}

async function submitFaultProof() {
  if (!app.channel || !app.channel.faultEvidence) return;
  const me = myPlayerRecord();
  if (!me) return;
  try {
    const res = await submitSignedTx({
      type: TX.SUBMIT_FAULT,
      submitter: app.pubkey,
      nonce: BigInt(me.nonce),
      channelId: app.channel.channelId,
      faultKind: app.channel.faultEvidence.kind,
      proofBytes: app.channel.faultEvidence.proofBytes,
      sig: ZERO64,
    });
    log(`Fault proof accepted at height ${res.height}! Hub slashed & both seats compensated 2*stake!`);
  } catch (err) {
    log(`Fault proof error: ${err.message}`);
  }
}

function testPlacementGuard() {
  const results = [];
  // Valid Shared write
  try {
    app.wasm.checkWrite(COMP.LOBBY_POS, PLACEMENT.SHARED, SYS.RULES, 8);
    results.push("Shared/LOBBY_POS by RULES: OK");
  } catch (e) {
    results.push(`Unexpected fail: ${e.message}`);
  }
  // Forbidden Local write into Shared consensus!
  try {
    app.wasm.checkWrite(COMP.LOCAL_PREDICTION, PLACEMENT.SHARED, SYS.RULES, 4);
    results.push("ERROR: Local write allowed!");
  } catch (e) {
    results.push(`Local->Shared REJECTED (${e.errorName})`);
  }
  // Forbidden Channel write into Shared!
  try {
    app.wasm.checkWrite(COMP.MATCH_ENTITY, PLACEMENT.SHARED, SYS.CHANNEL_SIM, 16);
    results.push("ERROR: Channel write allowed!");
  } catch (e) {
    results.push(`Channel->Shared REJECTED (${e.errorName})`);
  }
  app.lastPlacementResult = results;
  log(`Placement check: ${results.join(" | ")}`);
}

function showFreeze(msg) {
  const el = $("freezeBanner");
  el.textContent = msg;
  el.classList.remove("hidden");
}
function hideFreeze() {
  $("freezeBanner").classList.add("hidden");
}

// --- Rendering (Local-only Canvas presentation) ---
function drawSpriteAt(ctx, sprite, px, py, size) {
  const cell = size / 8;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const idx = sprite.pixels[y * 8 + x];
      if (idx === 0) continue;
      const [r, g, b] = sprite.palette[idx];
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      ctx.fillRect(px + x * cell, py + y * cell, Math.ceil(cell), Math.ceil(cell));
    }
  }
}

function renderLobby() {
  const canvas = $("lobbyCanvas");
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#070b16";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Subtle 32x32 grid
  const cell = canvas.width / 32;
  ctx.strokeStyle = "#111b33";
  ctx.lineWidth = 1;
  for (let i = 0; i <= 32; i += 4) {
    ctx.beginPath(); ctx.moveTo(i * cell, 0); ctx.lineTo(i * cell, canvas.height); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, i * cell); ctx.lineTo(canvas.width, i * cell); ctx.stroke();
  }

  if (!app.world) return;
  for (const p of app.world.players) {
    const px = p.x * cell - 4;
    const py = p.y * cell - 4;
    const cached = app.spriteCache.get(p.spriteBlobId);
    if (cached && cached.ok) {
      drawSpriteAt(ctx, cached.sprite, px, py, 20);
    } else {
      // Built-in default geometric fallback avatar when external sprite is missing or digest-corrupted!
      ctx.fillStyle = p.pubkey === app.pubkeyHex ? "#38bdf8" : "#fb923c";
      ctx.beginPath();
      ctx.arc(p.x * cell + 6, p.y * cell + 6, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#facc15";
      ctx.stroke();
    }
    if (p.hasLock) {
      ctx.strokeStyle = "#f87171";
      ctx.lineWidth = 2;
      ctx.strokeRect(px - 2, py - 2, 24, 24);
    }
    ctx.fillStyle = "#e2e8f0";
    ctx.font = "10px ui-monospace, monospace";
    ctx.fillText(p.name, px, py - 3);
  }
}

function renderMatch() {
  const canvas = $("matchCanvas");
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#070b16";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const statusEl = document.querySelector('[data-testid="match-status"]');
  if (!app.channel) {
    statusEl.textContent = "No active match";
    $("btnDirectSettle").disabled = true;
    $("btnSubmitFault").disabled = true;
    return;
  }

  const st = decodeMatchState(app.channel.confirmedBytes);
  const pred = app.overlay ? decodeMatchState(app.overlay.predictedBytes) : null;
  const cw = canvas.width / st.width;
  const ch = canvas.height / st.height;

  for (let y = 0; y < st.height; y++) {
    for (let x = 0; x < st.width; x++) {
      const t = st.tiles[y * st.width + x];
      if (t === 1) {
        ctx.fillStyle = "#1e293b";
        ctx.fillRect(x * cw + 1, y * ch + 1, cw - 2, ch - 2);
      } else {
        ctx.strokeStyle = "#0f172a";
        ctx.strokeRect(x * cw, y * ch, cw, ch);
        if (t === 2) {
          ctx.fillStyle = "#22d3ee";
          ctx.beginPath();
          ctx.arc(x * cw + cw / 2, y * ch + ch / 2, cw * 0.24, 0, Math.PI * 2);
          ctx.fill();
        } else if (t === 3) {
          ctx.fillStyle = "#facc15";
          ctx.beginPath();
          ctx.moveTo(x * cw + cw / 2, y * ch + ch * 0.15);
          ctx.lineTo(x * cw + cw * 0.85, y * ch + ch / 2);
          ctx.lineTo(x * cw + cw / 2, y * ch + ch * 0.85);
          ctx.lineTo(x * cw + cw * 0.15, y * ch + ch / 2);
          ctx.closePath();
          ctx.fill();
        }
      }
    }
  }

  // Render Tevm-MUD optimistic prediction ghost (Local placement) ahead of hub confirmation!
  if (pred) {
    const gx = app.channel.seat === 0 ? pred.p0X : pred.p1X;
    const gy = app.channel.seat === 0 ? pred.p0Y : pred.p1Y;
    ctx.strokeStyle = app.channel.seat === 0 ? "#38bdf8" : "#fb923c";
    ctx.setLineDash([4, 3]);
    ctx.lineWidth = 2;
    ctx.strokeRect(gx * cw + 4, gy * ch + 4, cw - 8, ch - 8);
    ctx.setLineDash([]);
  }

  // Confirmed Seat 0 (Cyan) & Seat 1 (Amber)
  ctx.fillStyle = "#38bdf8";
  ctx.fillRect(st.p0X * cw + 5, st.p0Y * ch + 5, cw - 10, ch - 10);
  ctx.fillStyle = "#fb923c";
  ctx.fillRect(st.p1X * cw + 5, st.p1Y * ch + 5, cw - 10, ch - 10);

  $("matchTick").textContent = `${st.tick} / ${st.maxTicks}`;
  $("overlayState").textContent = pred ? `predicting (+1)` : "synced";
  $("score0").textContent = String(st.p0Score);
  $("score1").textContent = String(st.p1Score);
  $("channelRoot").textContent = toHex(app.channel.confirmedRoot).slice(0, 24) + "…";

  statusEl.textContent = app.channel.frozen
    ? "FROZEN (FAULT)"
    : st.finished
      ? `FINISHED (winner=${st.winner === 0 ? "Seat0" : st.winner === 1 ? "Seat1" : "Draw"})`
      : `LIVE (Seat ${app.channel.seat})`;
  $("btnDirectSettle").disabled = !st.finished;
  $("btnSubmitFault").disabled = !app.channel.faultEvidence;
}

function renderWorldPanels() {
  if (!app.world || !app.consensus) return;
  document.querySelector('[data-testid="chain-height"]').textContent = String(app.consensus.height);
  document.querySelector('[data-testid="chain-finalized"]').textContent = String(app.consensus.finalizedHeight);
  document.querySelector('[data-testid="chain-epoch"]').textContent = String(app.consensus.epoch);

  const tb = $("playersTable");
  tb.innerHTML = app.world.players.map((p) => {
    const me = p.pubkey === app.pubkeyHex ? " ★" : "";
    return `<tr>
      <td>${p.name}${me}</td>
      <td>(${p.x},${p.y})</td>
      <td>${p.credits}</td>
      <td>${p.wins}/${p.losses}/${p.draws}</td>
      <td>${p.score}</td>
      <td>${p.hasLock ? "LOCKED" : "free"}</td>
    </tr>`;
  }).join("");

  const r = app.world.roots;
  const rootEntries = [
    ["state_root (combined)", r.stateRoot],
    ["entities_root", r.entitiesRoot],
    ["components_root", r.componentsRoot],
    ["resources_root", r.resourcesRoot],
    ["systems_root", r.systemsRoot],
    ["placement_root", r.placementRoot],
    ["blobs_root (Committed)", r.blobsRoot],
    ["channels_root", r.channelsRoot],
    ["event_root (mirrored)", r.eventRoot],
  ];
  $("rootsGrid").innerHTML = rootEntries.map(([k, v]) =>
    `<div class="root-item"><span>${k}</span>${v.slice(0, 28)}…</div>`
  ).join("");

  $("hubsList").textContent = app.world.hubs.map((h) =>
    `Hub #${h.entityId} ${h.pubkey.slice(0, 10)}… bond=${h.bondBalance} reserved=${h.reservedBond} settled=${h.settledCount} faults=${h.faultCount} cancelled=${h.cancelledCount} rep=${h.reputation}`
  ).join("\n") || "(none)";

  $("blobsList").textContent = app.world.blobs.map((b) =>
    `Blob #${b.blobId} [${b.kind}] ${b.byteLen}B sha256=${b.digest.slice(0, 16)}…`
  ).join("\n") || "(none)";

  renderLobby();
}

function connectWs() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  app.ws = ws;
  ws.addEventListener("open", () => {
    log("WebSocket connected to local-first hub");
    if (app.channel && !app.channel.frozen) {
      const st = decodeMatchState(app.channel.confirmedBytes);
      ws.send(JSON.stringify({
        type: "sync_channel",
        channelId: app.channel.channelIdHex,
        fromTick: st.tick,
      }));
    }
  });
  ws.addEventListener("message", async (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "hello") {
      document.querySelector('[data-testid="hub-mode"]').textContent = msg.faultMode;
      $("faultSelect").value = msg.faultMode;
    } else if (msg.type === "hub_fault_mode") {
      document.querySelector('[data-testid="hub-mode"]').textContent = msg.faultMode;
      $("faultSelect").value = msg.faultMode;
      log(`Hub fault mode set to: ${msg.faultMode}`);
      await refreshSprites();
    } else if (msg.type === "world_update") {
      app.world = msg.world;
      app.consensus = msg.consensus;
      renderWorldPanels();
      if (app.spriteCache.size === 0) await refreshSprites();
    } else if (msg.type === "open_channel_request") {
      await handleOpenChannelRequest(msg);
    } else if (msg.type === "channel_started") {
      await handleChannelStarted(msg);
    } else if (msg.type === "hub_tick") {
      await handleHubTick(msg);
    } else if (msg.type === "settlement_submitted") {
      log(`Hub submitted L1 settlement for channel ${msg.channelId.slice(0, 10)}…`);
    } else if (msg.type === "error") {
      log(`Hub error: ${msg.message}`);
    }
  });
}

async function boot() {
  try {
    app.manifest = await (await fetch("/api/manifest")).json();
    const wasmBytes = new Uint8Array(await (await fetch("/world.wasm")).arrayBuffer());
    // Verify exact world.wasm SHA-256 against genesis manifest BEFORE executing!
    app.wasm = await WorldWasm.fromBytes(wasmBytes, {
      expectedDigest: fromHex(app.manifest.wasmDigest),
      freshPerCall: false,
    });
    document.querySelector('[data-testid="wasm-status"]').textContent =
      `Verified world.wasm sha256=${toHex(app.wasm.wasmDigest).slice(0, 20)}… · chain=${app.manifest.chainId.slice(0, 12)}…`;

    await loadOrCreateIdentity();
    const status = await (await fetch("/api/status")).json();
    app.world = status.world;
    app.consensus = status.consensus;
    renderWorldPanels();
    await refreshSprites();
    await restoreChannelFromIdb();
    connectWs();

    // Wire UI buttons & keyboard controls
    $("btnRegister").addEventListener("click", registerPlayer);
    $("btnQueue").addEventListener("click", queueMatch);
    $("btnDirectSettle").addEventListener("click", submitDirectSettlement);
    $("btnSubmitFault").addEventListener("click", submitFaultProof);
    $("btnCheckPlacement").addEventListener("click", testPlacementGuard);
    $("btnApplyFault").addEventListener("click", async () => {
      const mode = $("faultSelect").value;
      await fetch("/api/hub/fault", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode }),
      });
    });
    for (const btn of document.querySelectorAll("[data-move]")) {
      btn.addEventListener("click", () => {
        const [dx, dy] = btn.dataset.move.split(",").map(Number);
        lobbyMove(dx, dy);
      });
    }
    for (const btn of document.querySelectorAll("[data-act]")) {
      btn.addEventListener("click", () => sendMatchAction(Number(btn.dataset.act)));
    }
    window.addEventListener("keydown", (e) => {
      if (document.activeElement?.tagName === "INPUT") return;
      const map = { ArrowUp: ACT.UP, KeyW: ACT.UP, ArrowDown: ACT.DOWN, KeyS: ACT.DOWN, ArrowLeft: ACT.LEFT, KeyA: ACT.LEFT, ArrowRight: ACT.RIGHT, KeyD: ACT.RIGHT };
      if (map[e.code] !== undefined && app.channel && !app.channel.frozen) {
        e.preventDefault();
        sendMatchAction(map[e.code]);
      }
    });

    // Expose clean test handle for automated Chromium verification
    window.__worldchain = {
      app,
      registerPlayer,
      lobbyMove,
      queueMatch,
      sendMatchAction,
      submitDirectSettlement,
      submitFaultProof,
      testPlacementGuard,
      refreshSprites,
    };
    log(`Ready! Identity ${app.pubkeyHex.slice(0, 12)}… (seat hint ${seatHint})`);
  } catch (err) {
    document.querySelector('[data-testid="wasm-status"]').textContent = `WASM ERROR: ${err.message}`;
    log(`Boot failed: ${err.message}`);
  }
}

boot();
