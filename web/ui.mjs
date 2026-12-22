// The page. Everything here is `local` state: it draws, tweens and reads keys, and nothing it
// holds can reach consensus except through `Client`.
//
// `#chain=<hex>` pins the expected chain id. `#auto=<name>` joins, walks and plays by itself.
import { Engine, hex, cat, NO_SEED } from './world.mjs';
import { Client, greedy } from './client.mjs';

const $ = (id) => document.getElementById(id);
const hash = new URLSearchParams(location.hash.slice(1));
async function bytes(path) {
  const res = await fetch(path);
  if (!res.ok) throw Error(`Cannot load ${path} (${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
}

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
    const tx = (await this.db).transaction('kv', mode);
    return new Promise((ok, no) => {
      const r = f(tx.objectStore('kv'));
      tx.oncomplete = () => ok(r.result);
      tx.onabort = () => no(tx.error);
    });
  }
  // Read and create in a single transaction so simultaneous tabs agree.
  async once(k, value) {
    const tx = (await this.db).transaction('kv', 'readwrite');
    return new Promise((ok, no) => {
      const table = tx.objectStore('kv');
      const read = table.get(k);
      read.onsuccess = () => { if (read.result === undefined) table.add(value, k); };
      tx.oncomplete = () => ok(read.result ?? value);
      tx.onabort = () => no(tx.error);
    });
  }
  get(k) { return this.run('readonly', (s) => s.get(k)); }
  put(k, v) { return this.run('readwrite', (s) => s.put(v, k)); }
  drop(k) { return this.run('readwrite', (s) => s.delete(k)); }
}

async function boot(onChange) {
  const genesis = await bytes('/genesis');
  const pins = new IdbStore('worldchain-networks');
  const chainId = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', cat(new TextEncoder().encode('wc/genesis\0'), genesis))));
  const expected = hash.get('chain') ?? await pins.get('genesis');
  if (expected !== null && expected !== undefined && expected !== chainId) throw Error('This hub serves a different chain.');
  const engine = await Engine.load(await bytes('/world.wasm'), genesis);
  if (hex(engine.nodeView(engine.nodeNew(genesis)).chain) !== chainId) throw Error('Invalid genesis.');
  if (!hash.has('chain') && await pins.once('genesis', chainId) !== chainId) throw Error('Chain changed during setup.');
  const info = await (await fetch('/info')).json();
  const store = new IdbStore(`worldchain-${chainId}`);
  const seed = await store.once('seed', crypto.getRandomValues(new Uint8Array(NO_SEED.length)));
  return { engine, chainId, client: new Client({ engine, genesis, seed, hub: location.origin, validators: info.peers, store, onChange }) };
}

try {
  await mount();
} catch (error) {
  document.body.dataset.phase = 'unavailable';
  $('status').textContent = error.message;
}

async function mount() {
  const {engine, chainId, client} = await boot(paint);
  const local = { seen: new Map(), sprites: new Map(), error: '' };
  await client.start();
  paint();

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
    movePlayer(move);
  });
  function movePlayer(move) {
    if (client.match) client.act(move); else if (client.shadow) attempt(() => client.walk(move));
  }
  for (const button of document.querySelectorAll('[data-move]')) button.onclick = () => movePlayer(Number(button.dataset.move));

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
    $('mode').textContent = match ? 'Gem Rush' : 'Lobby';
    $('height').textContent = 'Block ' + client.height;
    $('pad').hidden = !client.me;
    $('actions').hidden = Boolean(match);
    $('face').disabled = Boolean(match);
    $('join').hidden = Boolean(shadow);
    $('controls').hidden = !client.me;
    $('play').disabled = Boolean(match) || client.wanted;
    const text = match
      ? match.frozen ? `Match stopped: ${match.frozen}. ${client.accused ? 'Evidence sent to the chain.' : 'Seats unlock at the deadline.'}`
        : `Tick ${match.view.tick} of 64. You ${match.view.pawns[match.seat].gems}, opponent ${match.view.pawns[1 - match.seat].gems}.`
      : client.wanted ? 'Waiting for an opponent.'
        : last ? `Last match ${last.outcome}: you ${last.gems[last.seat]}, opponent ${last.gems[1 - last.seat]}.`
          : client.me ? 'Arrow keys walk in the lobby.' : shadow ? 'Joining.' : 'Choose a name to join the lobby.';
    const status = [text, local.error].filter(Boolean).join(' ');
    if ($('status').textContent !== status) $('status').textContent = status;
    document.body.dataset.phase = match ? 'match' : client.wanted ? 'queue' : last ? last.outcome : client.me ? 'lobby' : 'new';
    rows('players', [['Name', 'Points', 'Wins', 'Games'], ...final.players.filter((p) => !p.hub).map((p) => [p.name, p.points, p.wins, p.games])]);
    rows('hub', final.players.filter((p) => p.hub).flatMap((p) => [['Bond', p.hub.bond], ['Settled', p.hub.settled], ['Expired', p.hub.expired], ['Faults', p.hub.faults]]));
    const stateRoot = hex(engine.roots(client.raw.final).state);
    rows('chain', [['Final height', client.height], ['Tip height', client.raw.tipHeight], ['Pending', client.raw.pool], ['Chain', chainId.slice(0, 16)], ['State', stateRoot.slice(0, 16)]]);
    document.body.dataset.state = stateRoot;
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
      const label = p.hub ? `${p.name} (hub)` : p.name;
      const pad = ctx.measureText(label).width / 2 + 2;
      ctx.fillStyle = '#d8dee9';
      ctx.fillText(label, Math.max(pad, Math.min(640-pad, x*size+10)), y < 1 ? y*size+34 : y*size-4);
    }
  }

  function drawMatch(m) {
    const size = 80, v = m.shown;
    v.tiles.forEach((t, i) => { ctx.fillStyle = t === 1 ? '#4a5570' : (i + (i >> 3)) % 2 ? '#1a202c' : '#1f2735'; ctx.fillRect((i % 8) * size, (i >> 3) * size, size, size); });
    for (const g of v.gems) {
      ctx.save(); ctx.translate((g.x+.5)*size,(g.y+.5)*size); ctx.rotate(Math.PI/4);
      ctx.fillStyle='#ffb53d'; ctx.fillRect(-12,-12,24,24);
      ctx.fillStyle='#ffe9a2'; ctx.fillRect(-10,-10,12,12); ctx.restore();
    }
    v.pawns.forEach((p, seat) => {
      const { x, y } = ease(`${m.id}${seat}`, p);
      ctx.fillStyle = seat === m.seat ? '#7aa2f7' : '#e0787f';
      ctx.beginPath(); ctx.roundRect(x*size+12,y*size+12,56,56,14); ctx.fill();
      ctx.fillStyle='#192438';
      for(const dx of [27,45]) ctx.fillRect(x*size+dx,y*size+30,7,13);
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
}
