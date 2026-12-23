// A four-player grid race in one terminal, on a one-validator chain in memory. You are ann.
//
//   node docs/examples/grid-race.mjs          w a s d or arrows to move, space to wait, q to stop
//   node docs/examples/grid-race.mjs --auto   bots play every seat
//
// Everything a real game does is here: join, open a room, play signed steps, record a checkpoint,
// close. Only `send` would differ, because here a message is a function call. Keys are throwaway.
import { Tx, name16, u8 } from '../../web/world.mjs';
import { ROOM_CLOSED, RoomClient, Rooms, course, raceView, seedSigner } from '../../web/rooms.mjs';
import { engine, solo } from '../../test/solo.mjs';
import { seedOf } from '../../test/ref.mjs';

const auto = process.argv.includes('--auto');
const TRACK = course([
  'SS.....#....',
  'SS..#..#.##.',
  'SS..#....#..',
  'SS..####.#.F',
  '.........#.F',
], 120);

// Four accounts join. A block needs three more to become final.
const chain = solo(), names = ['ann', 'bob', 'cat', 'dan'];
for (const n of names) chain.send(chain.tx(n, Tx.JOIN, 0, name16(n)));
chain.advance(4);
const world = () => chain.view().final;
const players = engine.lobby(world()).players.filter((p) => names.includes(p.name));
const nameOf = (account) => players.find((p) => p.entity === account).name;
const signers = await Promise.all(players.map((p) => seedSigner(seedOf(p.name))));

// Bob drafts the room and operates it. Everyone checks the offer before signing.
const rooms = new Rooms(engine, chain.chain);
const members = players.map((p) => p.entity);
const offer = rooms.draft(world(), { operator: members[1], members, content: TRACK });
chain.send(rooms.termsTx(offer.terms, await Promise.all(signers.map((s) => rooms.consent(world(), offer, s)))));
chain.advance(4);
const room = rooms.find(world(), offer.terms);

const clients = [];
for (const signer of signers) {
  const saved = new Map(); // A browser would use IndexedDB.
  const store = { get: async (k) => saved.get(k), put: async (k, v) => { saved.set(k, v); } };
  const send = (message, to) => Promise.all(clients.filter((c) => c.signer !== signer && (to === 'all' || c.operates)).map((c) => c.receive(message)));
  clients.push(await RoomClient.start({ rooms, signer, store, send }, world(), room, offer));
}
const operator = clients[1];

/** The first direction of a shortest path to a finish cell, or 0. */
function steer(v, me) {
  const step = [[0, -1, 1], [0, 1, 2], [-1, 0, 3], [1, 0, 4]], seen = new Set([me.y * v.width + me.x]);
  for (const queue = [[me.x, me.y, 0]]; queue.length;) {
    const [x, y, first] = queue.shift();
    if (v.tiles[y * v.width + x] === 3) return first;
    for (const [dx, dy, dir] of step) {
      const nx = x + dx, ny = y + dy, at = ny * v.width + nx;
      if (nx < 0 || ny < 0 || nx >= v.width || ny >= v.height || v.tiles[at] === 1 || seen.has(at)) continue;
      seen.add(at);
      queue.push([nx, ny, first || dir]);
    }
  }
  return 0;
}

function draw(v) {
  const rows = Array.from({ length: v.height }, (_, y) => Array.from({ length: v.width }, (_, x) => ' #.F'[v.tiles[y * v.width + x]]));
  for (const r of v.runners) if (!r.place) rows[r.y][r.x] = nameOf(r.account)[0].toUpperCase();
  console.log(`${auto ? '' : '\x1b[2J\x1b[H'}step ${v.tick}  signed by all: ${operator.view.agreed}\n${rows.map((r) => r.join(' ')).join('\n')}\n`);
}

const KEYS = { w: 1, s: 2, a: 3, d: 4, '\x1b[A': 1, '\x1b[B': 2, '\x1b[D': 3, '\x1b[C': 4, ' ': 0, q: null, '\x03': null };
const press = () => new Promise((resolve) => {
  process.stdin.setRawMode(true).resume().setEncoding('utf8').on('data', function on(k) {
    if (!(k in KEYS)) return;
    process.stdin.off('data', on).setRawMode(false).pause();
    resolve(KEYS[k]);
  });
});

let v = raceView(TRACK, operator.view.state);
while (!v.finished) {
  if (!auto || v.tick % 5 === 0) draw(v);
  const mine = v.runners[0];
  const key = auto || mine.place ? steer(v, mine) : await press();
  if (key === null) break;
  for (const [i, c] of clients.entries()) if (!v.runners[i].place) await c.play(u8(i === 0 ? key : v.tick % 4 === i ? 0 : steer(v, v.runners[i])));
  await operator.round();
  v = raceView(TRACK, operator.view.state);
}
draw(v);

// Any member could post this. The chain learns a hash, a count and four signatures.
for (const c of clients) await c.finish();
chain.send(clients[2].checkTx());
chain.advance(4);
const end = rooms.get(world(), room);
for (const r of v.runners.filter((r) => r.place).sort((a, b) => a.place - b.place)) console.log(`${r.place}. ${nameOf(r.account)}`);
console.log(end.status === ROOM_CLOSED ? `closed on chain at step ${end.seq}` : 'still open');
