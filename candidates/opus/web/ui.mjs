// The page. Everything here is `local` state: it draws, tweens and reads keys, and nothing it
// holds can reach consensus except through `Client`.
//
// `#chain=<hex>` pins the expected chain id. `#auto=<name>` joins, walks and plays by itself.
import { Engine, hex, NO_SEED } from './world.mjs';
import { Client, greedy } from './client.mjs';

const $ = (id) => document.getElementById(id);
const hash = new URLSearchParams(location.hash.slice(1));
const bytes = async (path) => new Uint8Array(await (await fetch(path)).arrayBuffer());

class IdbStore {
  constructor(name) {
    this.db = new Promise((ok, no) => {
      const r = indexedDB.open(name, 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => ok(r.result);
      r.onerror = () => no(r.error);
    });
  }
  async run(mode, f) {
    const s = (await this.db).transaction('kv', mode).objectStore('kv');
    return new Promise((ok, no) => { const r = f(s); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
  }
  get(k) { return this.run('readonly', (s) => s.get(k)); }
  put(k, v) { return this.run('readwrite', (s) => s.put(v, k)); }
  drop(k) { return this.run('readwrite', (s) => s.delete(k)); }
}

const genesis = await bytes('/genesis');
const engine = await Engine.load(await bytes('/world.wasm'), genesis);
const chainId = hex(engine.nodeView(engine.nodeNew(genesis)).chain);
if (hash.has('chain') && hash.get('chain') !== chainId) throw new Error(fail('This hub serves a different chain.'));
const info = await (await fetch('/info')).json();
const store = new IdbStore(`worldchain-${chainId.slice(0, 16)}`);
let seed = await store.get('seed');
if (!seed) { seed = crypto.getRandomValues(new Uint8Array(NO_SEED.length)); await store.put('seed', seed); }

const local = { camera: { x: 0, y: 0 }, seen: new Map(), sprites: new Map(), error: '' };
const client = new Client({ engine, genesis, seed, hub: location.origin, validators: info.peers, store, onChange: paint });
globalThis.worldchain = client; // For tests and the console.
await client.start();
paint();

function fail(text) { $('status').textContent = text; return text; }

function attempt(f) {
  try { local.error = ''; f(); } catch (e) { local.error = `Refused: ${e.why ?? e.message}`; }
  paint();
}

$('join').onsubmit = (e) => { e.preventDefault(); attempt(() => client.join($('name').value)); };
$('play').onclick = () => client.queue().then(paint);
$('face').onclick = () => client.setAvatar(crypto.getRandomValues(new Uint8Array(32))).catch((e) => { local.error = e.message; paint(); });

const KEYS = { ArrowUp: 1, ArrowDown: 2, ArrowLeft: 3, ArrowRight: 4, w: 1, s: 2, a: 3, d: 4 };
addEventListener('keydown', (e) => {
  const move = KEYS[e.key];
  if (!move || e.target.tagName === 'INPUT') return;
  e.preventDefault();
  if (client.match) client.act(move); else if (client.shadow) attempt(() => client.walk(move));
});

function rows(id, data) {
  $(id).replaceChildren(...data.map((cells, i) => {
    const tr = document.createElement('tr');
    tr.append(...cells.map((c) => Object.assign(document.createElement(i === 0 && id === 'players' ? 'th' : 'td'), { textContent: c })));
    return tr;
  }));
}

function paint() {
  const { final, shadow, match, last } = client;
  if (!final) return;
  $('join').hidden = Boolean(shadow);
  $('controls').hidden = !client.me;
  $('play').disabled = Boolean(match) || client.wanted;
  const text = match
    ? match.frozen ? `Match stopped: ${match.frozen}. ${client.accused ? 'Evidence sent to the chain.' : 'Seats unlock at the deadline.'}`
      : `Tick ${match.view.tick} of 64. You ${match.view.pawns[match.seat].gems}, opponent ${match.view.pawns[1 - match.seat].gems}.`
    : client.wanted ? 'Waiting for an opponent.'
      : last ? `Last match ${last.outcome}: you ${last.gems[last.seat]}, opponent ${last.gems[1 - last.seat]}.`
        : client.me ? 'Arrow keys walk in the lobby.' : shadow ? 'Joining.' : 'Choose a name to join the lobby.';
  $('status').textContent = [text, local.error].filter(Boolean).join(' ');
  document.body.dataset.phase = match ? 'match' : client.wanted ? 'queue' : last ? last.outcome : client.me ? 'lobby' : 'new';
  rows('players', [['Name', 'Points', 'Wins', 'Games'], ...final.players.filter((p) => !p.hub).map((p) => [p.name, p.points, p.wins, p.games])]);
  rows('hub', final.players.filter((p) => p.hub).flatMap((p) => [['Bond', p.hub.bond], ['Settled', p.hub.settled], ['Expired', p.hub.expired], ['Faults', p.hub.faults]]));
  rows('chain', [['Final height', client.height], ['Tip height', client.raw.tipHeight], ['Pending', client.raw.pool], ['Chain', chainId.slice(0, 16)], ['State', hex(engine.roots(client.raw.final).state).slice(0, 16)]]);
  document.body.dataset.state = hex(engine.roots(client.raw.final).state);
}

/** An avatar is 32 bytes, one bit per pixel of a mirrored 8x8 face in one color. */
function sprite(player) {
  if (!player.avatar) return null;
  const id = hex(player.avatar.slice(8));
  if (!local.sprites.has(id)) { local.sprites.set(id, null); client.content(player.avatar).then((b) => local.sprites.set(id, b)); }
  return local.sprites.get(id); // Null draws the plain tile: missing or false bytes change nothing else.
}

const color = (key) => `hsl(${(key[0] * 256 + key[1]) % 360} 65% 60%)`;
const ctx = $('board').getContext('2d');

/** Eases toward the latest state, so 10 ticks a second look smooth. */
function ease(id, to) {
  const p = local.seen.get(id) ?? { ...to };
  p.x += (to.x - p.x) * 0.3; p.y += (to.y - p.y) * 0.3;
  local.seen.set(id, p);
  return p;
}

function draw() {
  ctx.clearRect(0, 0, 640, 640);
  if (client.match) drawMatch(client.match); else drawLobby();
  requestAnimationFrame(draw);
}

function drawLobby() {
  const size = 20;
  ctx.fillStyle = '#1d2431';
  for (let y = 0; y < 32; y++) for (let x = y % 2; x < 32; x += 2) ctx.fillRect(x * size, y * size, size, size);
  ctx.font = '12px system-ui'; ctx.textAlign = 'center';
  for (const p of client.predicted?.players ?? []) {
    const { x, y } = ease(p.entity, p), face = sprite(p);
    ctx.fillStyle = color(face ?? p.key);
    if (face) for (let i = 0; i < 32; i++) { if (face[i] & 1) for (const c of [i % 4, 7 - (i % 4)]) ctx.fillRect(x * size + c * 2.5, y * size + (i >> 2) * 2.5, 2.5, 2.5); }
    else ctx.fillRect(x * size + 3, y * size + 3, size - 6, size - 6);
    ctx.fillStyle = '#d8dee9'; ctx.fillText(p.hub ? `${p.name} (hub)` : p.name, x * size + 10, y * size - 4);
  }
}

function drawMatch(m) {
  const size = 80, v = m.shown;
  v.tiles.forEach((t, i) => { ctx.fillStyle = t === 1 ? '#4a5570' : (i + (i >> 3)) % 2 ? '#1a202c' : '#1f2735'; ctx.fillRect((i % 8) * size, (i >> 3) * size, size, size); });
  ctx.fillStyle = '#e0c15a';
  for (const g of v.gems) { ctx.beginPath(); ctx.arc((g.x + 0.5) * size, (g.y + 0.5) * size, 14, 0, 7); ctx.fill(); }
  v.pawns.forEach((p, seat) => {
    const { x, y } = ease(`${m.id}${seat}`, p);
    ctx.fillStyle = seat === m.seat ? '#7aa2f7' : '#e0787f';
    ctx.fillRect(x * size + 14, y * size + 14, size - 28, size - 28);
  });
}
draw();

if (hash.has('auto')) {
  const name = hash.get('auto');
  let walked = false;
  setInterval(() => {
    if (!client.shadow) return attempt(() => client.join(name));
    if (!client.me) return;
    if (client.match) { const m = client.match; const a = greedy(m.view, m.seat); if (a) client.act(a); return; }
    if (!walked) { walked = true; attempt(() => client.walk(client.shadow.x ? 3 : 4)); $('face').click(); return; }
    if (!client.wanted && !client.last) client.queue();
  }, 60);
}
