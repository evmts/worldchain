// Runs the example shown in the Product and Engineering videos and records what happened.
//   node run_example.mjs <worldchain checkout> <empty work dir> <evidence.json> [port]
// Everything is loopback and disposable: five local processes, generated throwaway keys, play credits.
// It uses the repository's own CLI, host and client code. It opens no browser and needs no passkey.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const [src, work, outFile, port = '7630'] = process.argv.slice(2).map((x, i) => (i < 3 ? path.resolve(x) : x));
if (!outFile) throw Error('usage: run_example.mjs <checkout> <work dir> <evidence.json> [port]');
const load = (f) => import(pathToFileURL(path.join(src, f)));
const w = await load('web/world.mjs');
const { Client, bot } = await load('web/client.mjs');
const { deploy, published } = await load('web/catalog.mjs');
const { describe, build, practice, suggest } = await load('web/studio.mjs');
const { prepare, launch, kill } = await load('host/network.mjs');
const { Journal, audit } = await load('host/node.mjs');
const { hex, Tx, Refused } = w;

const out = { node: process.version, platform: `${process.platform} ${process.arch}`, startedAt: new Date().toISOString() };
const sha = (b) => createHash('sha256').update(b).digest('hex');
out.wasm = { bytes: fs.statSync(path.join(src, 'world.wasm')).size, sha256: sha(fs.readFileSync(path.join(src, 'world.wasm'))) };

// 1. The studio CLI, exactly as a developer types it.
const cli = (...a) => execFileSync(process.execPath, [path.join(src, 'host/studio.mjs'), ...a], { cwd: work, encoding: 'utf8' }).trim();
out.cli = [];
const step = (...a) => { const text = cli(...a); out.cli.push({ cmd: `node host/studio.mjs ${a.join(' ')}`, out: text }); return text; };
step('new', 'game.json', '1');
const file = path.join(work, 'game.json'), spec = JSON.parse(fs.readFileSync(file, 'utf8'));
out.before = { ...spec };
step('test', 'game.json'); // The unedited template.
Object.assign(spec, { name: 'Gem Pass', meet: 'pass' });
fs.writeFileSync(file, JSON.stringify(spec, null, 2) + '\n');
out.after = spec;
step('build', 'game.json');
step('test', 'game.wasm');
step('test', 'game.wasm'); // Same bytes, same moves, so the same root.
const bytes = new Uint8Array(fs.readFileSync(path.join(work, 'game.wasm')));
// A spec with an illegal value is refused before any file is written.
fs.writeFileSync(path.join(work, 'bad.json'), JSON.stringify({ ...spec, finale: 40 }));
try { step('build', 'bad.json'); throw Error('bad.json built'); } catch (e) { out.badSpec = String(e.stderr ?? e.message).trim(); }

// 2. A real local network: four validators and one hub, at the demo's default pace.
const net = prepare({ dir: path.join(work, 'net'), port: Number(port) });
const { engine } = net;
out.game = { rules: describe(engine, bytes).rules, cost: describe(engine, bytes).cost, size: bytes.length, digest: hex(engine.contentDigest(bytes)) };
const t0 = performance.now(), at = () => Math.round(performance.now() - t0);
const names = ['validator-0', 'validator-1', 'validator-2', 'validator-3', 'hub'];
const procs = [];
const events = (out.events = []);
const mark = (what, extra = {}) => events.push({ ms: at(), what, ...extra });
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function until(what, f, ms = 60_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(10)) { const v = await f(); if (v) return v; }
  throw Error(`timed out waiting for ${what}`);
}
const clients = [];
let kept;
const acts = [], seen = {};
try {
  procs.push(...(await Promise.all(names.map((n) => launch(net, n, { quiet: true })))));
  mark('five processes listening');
  for (const name of ['ann', 'bob']) {
    const c = new Client({ engine, genesis: net.genesis, seed: new Uint8Array(randomBytes(32)), hub: net.hub, validators: net.validators });
    clients.push(c);
    await c.start();
    c.join(name);
  }
  const [ann, bob] = clients;
  await until('both to join', () => ann.me && bob.me);
  mark('ann and bob joined', { height: ann.height });
  const release = await deploy(ann, bytes);
  const map = await until('publication', () => published(ann, release.publisher, release.digest));
  mark('game published', { height: ann.height, map });
  await until('bob to see it', () => bob.final.maps.some((m) => m.entity === map));
  // Bob checks the bytes himself, and altered bytes fail that check.
  const row = bob.final.maps.find((m) => m.entity === map).row;
  if (!w.same(await bob.content(row), bytes)) throw Error('bob got other bytes');
  const flipped = bytes.slice(); flipped[flipped.length - 5] ^= 1;
  try { engine.checkContent(row, flipped); } catch (e) { out.flippedByte = e.why; }
  await Promise.all([ann.queue(map), bob.queue(map)]);
  await until('a match', () => ann.match && bob.match);
  kept = ann.match;
  mark('channel open', { height: ann.height, lease: kept.lease, seat: kept.seat, id: kept.id });
  // Follow one press by ann through the wire.
  const post = ann.post.bind(ann), commit = ann.tick.bind(ann);
  ann.post = (p, d) => { if (p === 'act') acts.push({ ms: at(), body: { ...d }, bytes: JSON.stringify(d).length }); return post(p, d); };
  ann.tick = (b) => { const r = commit(b); if (b.length >= 4) seen[new w.Reader(b).u32()] ??= at(); return r; };
  const timer = setInterval(() => clients.forEach(bot), 8);
  await until('the last tick', () => !ann.match || ann.match.view.finished);
  mark('64 ticks verified');
  await until('settlement', () => ann.last && bob.last);
  clearInterval(timer);
  mark('settled', { height: ann.height, outcome: ann.last.outcome });
  out.rollback = ann.last.rollback;
  out.players = ann.final.players.map(({ name, points, wins, games, hub }) => ({ name, points, wins, games, hub }));
  out.states = await until('one state root everywhere', async () => {
    const vs = await Promise.all(net.validators.map(async (u) => (await fetch(`${u}/view`)).json()));
    const all = [...vs.map((v, i) => ({ who: `validator-${i}`, height: v.height, state: v.state })),
      ...clients.map((c, i) => ({ who: ['ann', 'bob'][i], height: c.height, state: hex(engine.roots(c.raw.final).state) }))];
    return all.every((v) => v.height === all[0].height && v.state === all[0].state) && all;
  });
} finally {
  clients.forEach((c) => c.stop());
  await Promise.all(procs.map(kill));
}

// 3. Rebuild the match from the saved ticks, then the chain from one validator's journal.
const seats = ['ann', 'bob'];
if (kept.seat === 1) seats.reverse();
let s = kept.start;
// Per tick: both cells (y * 8 + x), both scores, then the cells that hold a mark.
const frame = (v) => [v.pawns.map((p) => p.y * 8 + p.x), v.pawns.map((p) => p.gems), v.gems.map((g) => g.y * 8 + g.x)];
out.match = { seats, tiles: [...engine.sessionView(s).tiles], frames: [frame(engine.sessionView(s))], codes: [] };
const sessions = [s];
for (const t of kept.ticks) {
  s = engine.sessionCommit(s, t);
  sessions.push(s);
  out.match.codes.push([t[4], t[5]]);
  out.match.frames.push(frame(engine.sessionView(s)));
}
out.match.root = hex(engine.sessionView(s).root);
const settle = engine.sessionSettle(s);
const journal = new Journal(path.join(work, 'net', 'validator-0', 'journal.bin'));
const replay = audit(engine, net.genesis, journal.certs);
const kinds = Object.fromEntries(Object.entries(Tx).map(([k, v]) => [v, k]));
out.chain = journal.certs.map((c) => { const b = w.parseCertified(c); return { height: b.height, bytes: b.bytes.length, votes: b.votes.length, txs: b.txs.map((t) => ({ kind: kinds[t.kind] ?? t.kind, bytes: t.bytes.length })) }; });
journal.close();
out.audit = { height: replay.height, state: hex(engine.roots(replay.final).state) };
out.sizes = { tick: kept.ticks[0].length, ticks: kept.ticks.reduce((n, t) => n + t.length, 0), settle: settle.length };

// The request the Engineering video follows: ann's first press that the hub put into a tick.
for (const a of acts) {
  const n = kept.ticks.findIndex((t) => w.same(t.slice(6 + 64 * kept.seat, 70 + 64 * kept.seat), w.unhex(a.body.sig)));
  if (n < 0) continue;
  const code = kept.ticks[n][4 + kept.seat];
  out.act = { ...a, tick: n, code, lag: code >> 3, verifiedMs: seen[n], root: hex(kept.ticks[n].slice(134, 166)) };
  break;
}
out.acts = { posted: acts.length, landed: out.match.codes.filter((c) => c[kept.seat]).length };
{
  const r = new w.Reader(settle.slice(37));
  const b = new w.Reader(r.blob());
  b.u32(); b.blob();
  const log = b.blob().length, receipts = [0, 1].map(() => b.many((x) => x.take(64)).length);
  out.settlement = { bytes: settle.length, game: bytes.length, log, receipts, moves: [0, 1].map((i) => out.match.codes.filter((c) => c[i]).length) };
}

// 4. Refusals. The hub key here is the throwaway one this script generated above.
const hubSeed = new Uint8Array(fs.readFileSync(path.join(work, 'net', 'hub.seed')));
const why = (f) => { try { f(); return 'accepted'; } catch (e) { if (!(e instanceof Refused)) throw e; return e.why; } };
const n = kept.ticks.findIndex((t) => t[4] || t[5]), good = kept.ticks[n];
const root = good.slice(); root[140] ^= 1;
const code = good.slice(); code[4] ^= 1;
out.refusals = { firstMoveTick: n, alteredRoot: why(() => engine.sessionCommit(sessions[n], root)), alteredAction: why(() => engine.sessionCommit(sessions[n], code)), sameTickTwice: why(() => engine.sessionCommit(sessions[n + 1], good)) };

// 5. Cost of each step as the log grows. Medians on this shared machine.
const RUNS = 15;
const median = (f) => { const xs = []; for (let i = 0; i < RUNS; i++) { const a = performance.now(); f(); xs.push(performance.now() - a); } return +xs.sort((a, b) => a - b)[RUNS >> 1].toFixed(3); };
out.cost = { runs: RUNS, rows: [] };
for (const k of [0, 8, 16, 24, 32, 40, 48, 56, 63]) {
  out.cost.rows.push({ tick: k, hub: median(() => engine.sessionTick(hubSeed, sessions[k])), seat: median(() => engine.sessionCommit(sessions[k], kept.ticks[k])) });
}
out.cost.empty = median(() => engine.contentDigest(new Uint8Array(1)));

// 6. The rule change, over many practice seeds. A stand-off is a match whose pawns both keep
// their cells for the last 8 ticks. The bot plays both seats.
const sweep = (meet) => Array.from({ length: 32 }, (_, seed) => {
  const cart = build(engine, { ...out.before, meet }), moves = [], cells = [];
  for (let i = 0; i < 64; i++) {
    moves.push([0, 1].map((seat) => suggest(engine, cart, moves, seat, seed)));
    cells.push(practice(engine, cart, moves, seed).pawns.map((p) => p.y * 8 + p.x).join());
  }
  const points = practice(engine, cart, moves, seed).pawns.map((p) => p.gems);
  return { seed, points, standoff: cells.slice(-9).every((c) => c === cells.at(-1)) };
});
out.sweep = { block: sweep('block'), pass: sweep('pass') };
// One top-level key per line keeps the file small and its diffs readable.
fs.writeFileSync(outFile, '{\n' + Object.entries(out).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(',\n') + '\n}\n');
console.log('wrote', outFile);
