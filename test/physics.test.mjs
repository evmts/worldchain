import test from 'node:test';
import assert from 'node:assert/strict';
import { Refused, hex, same } from '../web/world.mjs';
import {
  PONG_AI, PONG_DOWN, PONG_IDLE, PONG_LEFT, PONG_RIGHT, PONG_TYPES, PONG_UP,
  PLAT_AI, PLAT_IDLE, PLAT_JUMP,
  Practice, PlatformerSession, PongSession,
  decodePhysicsWorld, encodePhysicsWorld, findPath, lineOfSight,
  physicsQueryAabb, physicsStep, platformer,
  pong, pongApplyDelta, pongChanged, pongInit, pongQuery, pongScrub,
  pongStep, pongStepMany, pongUndo, pongVerifyRoots, pongView,
} from '../web/pong.mjs';
import { engine, wasm } from './solo.mjs';

const refused = (why) => (e) => e instanceof Refused && (!why || e.why === why || assert.fail(`refused with ${e.why}, not ${why}`));

test('world.wasm remains import-free with only wc_call exported', () => {
  const m = new WebAssembly.Module(wasm);
  assert.deepEqual(WebAssembly.Module.imports(m), []);
  assert.deepEqual(WebAssembly.Module.exports(m).filter((e) => e.name.startsWith('wc_')).map((e) => e.name), ['wc_call']);
});

test('pong(engine, inputs) returns display-pixel geometry, serves, bounces, and scores deterministically', () => {
  const init = pong(engine, []);
  assert.equal(init.width, 640);
  assert.equal(init.height, 400);
  assert.equal(init.tick, 0);
  assert.deepEqual(init.scores, [0, 0]);
  assert.equal(init.paddles.length, 2);
  assert.deepEqual(init.paddles[0], { x: 24, y: 160, w: 14, h: 80 });
  assert.deepEqual(init.paddles[1], { x: 602, y: 160, w: 14, h: 80 });
  assert.deepEqual(init.ball, { x: 320, y: 200, r: 8 });

  // Input codes 0, 1, 2, 3, 4, 255 are all accepted; UP decreases y and DOWN increases y by 7 px/tick.
  const step1 = pong(engine, [[PONG_UP, PONG_DOWN]]);
  assert.equal(step1.tick, 1);
  assert.equal(step1.paddles[0].y, init.paddles[0].y - 7);
  assert.equal(step1.paddles[1].y, init.paddles[1].y + 7);

  const step2 = pong(engine, [[PONG_UP, PONG_DOWN], [PONG_LEFT, PONG_RIGHT]]);
  assert.equal(step2.tick, 2);
  assert.equal(step2.paddles[0].y, step1.paddles[0].y);
  assert.equal(step2.paddles[1].y, step1.paddles[1].y);

  // During serve, AI steers a displaced paddle smoothly back toward center.
  const step3 = pong(engine, [[PONG_UP, PONG_DOWN], [PONG_LEFT, PONG_RIGHT], [PONG_IDLE, PONG_AI]]);
  assert.equal(step3.tick, 3);
  assert.equal(step3.paddles[1].y, init.paddles[1].y);

  // Idle players allow serve launch and goal scoring.
  const idleInputs = Array.from({ length: 120 }, () => [PONG_IDLE, PONG_IDLE]);
  const scoredA = pong(engine, idleInputs, { seed: 2 });
  const scoredB = pong(engine, idleInputs, { seed: 2 });
  assert.equal(scoredA.tick, 120);
  assert.ok(scoredA.scores[0] + scoredA.scores[1] >= 1, 'ball should score when paddles stay idle');
  assert.equal(hex(scoredA.root), hex(scoredB.root), 'identical replays must produce identical roots');

  // A short match with winScore=2 finishes cleanly and freezes scores while keeping tick count exact.
  const shortMatch = pong(engine, Array.from({ length: 300 }, () => [PONG_IDLE, PONG_IDLE]), { seed: 2, winScore: 2 });
  assert.equal(shortMatch.tick, 300);
  assert.equal(shortMatch.finished, true);
  assert.ok(shortMatch.winner === 1 || shortMatch.winner === 2);
  assert.equal(shortMatch.scores[shortMatch.winner - 1], 2);

  // Bot vs bot rallies bounce cleanly across paddles and stay inside arena bounds.
  const botInputs = Array.from({ length: 260 }, () => [PONG_AI, PONG_AI]);
  const bots = pong(engine, botInputs, { seed: 7 });
  assert.equal(bots.tick, 260);
  assert.ok(bots.maxRally >= 2, `expected real rally bounces, got maxRally=${bots.maxRally}`);
  for (const p of bots.paddles) {
    assert.ok(p.y >= 8 && p.y + p.h <= bots.height - 8, 'paddle stayed within walls');
  }
  assert.ok(bots.ball.y - bots.ball.r >= 0 && bots.ball.y + bots.ball.r <= bots.height, 'ball stayed inside vertical arena');

  // Invalid input codes fail closed with BadInput.
  assert.throws(() => pong(engine, [[42, PONG_IDLE]]), refused('BadInput'));
});

test('rejected or empty inputs after seeking preserve the entire Pong stream', () => {
  const game = new PongSession(engine, { checkpointEvery: 1 });
  const inputs = [[0, 1], [1, 2], [0, 0]];
  for (const pair of inputs) game.step(...pair);
  const end = game.state;
  game.scrub(1);
  const before = game.state;
  assert.throws(() => game.step(7, 0), refused('BadInput'));
  assert.throws(() => game.stepMany([[0, 0], [0, 7]]), refused('BadInput'));
  game.stepMany([]);
  assert.equal(game.cursor, 1);
  assert.deepEqual(game.state, before);
  assert.deepEqual(game.exportReplay().inputs, inputs);
  game.scrub(3);
  assert.deepEqual(game.state, end);
  game.scrub(1);
  game.stepMany([[2, 2]]);
  assert.deepEqual(game.exportReplay().inputs, [[0, 1], [2, 2]]);
  assert.deepEqual(game.state, PongSession.fromReplay(engine, game.exportReplay()).state);
});

test('PongSession incremental steps, delta forward/undo, checkpoint scrubbing and one-shot pong agree bit-for-bit', () => {
  const inputs = Array.from({ length: 100 }, (_, i) => [
    i % 11 === 0 ? PONG_UP : i % 7 === 0 ? PONG_DOWN : PONG_AI,
    i % 13 === 0 ? PONG_DOWN : PONG_AI,
  ]);

  const session = new PongSession(engine, { seed: 19, winScore: 7, checkpointEvery: 16 });
  const roots = [hex(session.view.root)];
  const deltas = [];
  let mirror = pongInit(engine, { seed: 19, winScore: 7 }).state;

  for (const [a, b] of inputs) {
    const view = session.step(a, b);
    roots.push(hex(view.root));
    const delta = session.deltas[session.deltas.length - 1];
    deltas.push(delta);
    // Forward delta replay reaches exact same root without running physics.
    mirror = pongApplyDelta(engine, mirror, delta).state;
    assert.equal(hex(pongView(engine, mirror).root), hex(view.root));
  }

  // One-shot `pong(engine, inputs)` matches incremental session bit-for-bit.
  const oneShot = pong(engine, inputs, { seed: 19, winScore: 7 });
  assert.equal(hex(oneShot.root), roots[100]);
  assert.deepEqual(oneShot.paddles, session.view.paddles);
  assert.deepEqual(oneShot.ball, session.view.ball);
  assert.deepEqual(oneShot.scores, session.view.scores);

  // Batch `pongStepMany` matches incremental session bit-for-bit.
  const init0 = pongInit(engine, { seed: 19, winScore: 7 });
  const batched = pongStepMany(engine, init0.state, inputs);
  assert.equal(hex(batched.view.root), roots[100]);

  // Verify incremental dirty-table root equals full ECS World.root().
  const check = pongVerifyRoots(engine, session.state);
  assert.equal(check.equal, true);
  assert.equal(hex(check.full), roots[100]);

  // Scrubbing backward, forward, and to arbitrary ticks always yields the exact recorded root.
  for (const t of [99, 95, 50, 17, 0, 33, 64, 100, 12, 88]) {
    const v = session.scrub(t);
    assert.equal(v.tick, t);
    assert.equal(hex(v.root), roots[t], `scrub mismatch at tick ${t}`);
    const direct = pongScrub(engine, inputs, t, { seed: 19, winScore: 7 });
    assert.equal(hex(direct.view.root), roots[t], `direct pongScrub mismatch at tick ${t}`);
  }

  // Full backward delta unwind via `pongUndo` from tick 100 -> 0 matches every historical root.
  let cur = session.scrub(100) && session.state;
  for (let t = 99; t >= 0; t--) {
    const prev = pongUndo(engine, cur, deltas[t]);
    cur = prev.state;
    assert.equal(prev.view.tick, t);
    assert.equal(hex(prev.view.root), roots[t], `undo mismatch at tick ${t}`);
  }

  // Replay export/import reproduces identical state.
  const imported = PongSession.fromReplay(engine, session.exportReplay());
  assert.equal(hex(imported.view.root), roots[100]);
});

test('ECS typed queries and tick-stamped change detection work through WASM', () => {
  let { state } = pongInit(engine, { seed: 3 });
  // Paddles hold TRANSFORM + PADDLE (entities 1, 2).
  assert.deepEqual(pongQuery(engine, state, [PONG_TYPES.TRANSFORM, PONG_TYPES.PADDLE]), [1, 2]);
  // All colliders excluding goals (paddles 1,2 + ball 3 + walls 4,5).
  assert.deepEqual(pongQuery(engine, state, [PONG_TYPES.COLLIDER], [PONG_TYPES.GOAL]), [1, 2, 3, 4, 5]);
  // Step 1 tick moving ONLY left paddle UP (ball is still in serve countdown, right paddle idle).
  state = pongStep(engine, state, PONG_UP, PONG_IDLE).state;
  const moved = pongChanged(engine, state, [PONG_TYPES.TRANSFORM], [PONG_TYPES.TRANSFORM], 0);
  assert.deepEqual(moved, [1], 'only left paddle transform changed on tick 1');

  // The right paddle was last written at tick 0. Undo must restore that stamp.
  const step = pongStep(engine, state, PONG_IDLE, PONG_DOWN);
  const restored = pongUndo(engine, step.state, step.delta).state;
  assert.deepEqual(pongChanged(engine, restored, [PONG_TYPES.TRANSFORM], [PONG_TYPES.TRANSFORM], 0), [1]);
  assert.deepEqual(restored, state);
  assert.deepEqual(pongApplyDelta(engine, restored, step.delta).state, step.state);
});

test('standalone 2D physics: broad-phase SpatialGrid, bounces, triggers and canonical codecs', () => {
  const world0 = encodePhysicsWorld({
    gravity: { x: 0, y: 0 },
    originX: 0,
    originY: 0,
    cellSize: 64,
    cols: 10,
    rows: 8,
    bodies: [
      { entity: 1, kind: 'dynamic', shape: 'circle', x: 50, y: 100, vx: 20, vy: 0, r: 8, restitution: 1 },
      { entity: 2, kind: 'trigger', shape: 'box', x: 90, y: 100, hx: 15, hy: 30 },
      { entity: 3, kind: 'static', shape: 'box', x: 140, y: 100, hx: 10, hy: 80, restitution: 1 },
    ],
  });

  // Broad-phase spatial query finds bodies overlapping [70..160] x [70..130] -> entities 2 and 3.
  assert.deepEqual(physicsQueryAabb(engine, world0, 70, 70, 160, 130), [2, 3]);

  // Step through trigger Enter -> Stay -> Exit and elastic wall bounce.
  const s1 = physicsStep(engine, world0, 1, 2); // x=70, overlaps trigger [75..105] with r=8 -> Enter
  assert.deepEqual(s1.triggers, [{ a: 1, b: 2, phase: 'enter' }]);
  const s2 = physicsStep(engine, s1.world, 1, 2); // x=90 -> Stay
  assert.deepEqual(s2.triggers, [{ a: 1, b: 2, phase: 'stay' }]);
  const s3 = physicsStep(engine, s2.world, 1, 2); // x=110 -> overlaps [75..105] with r=8 -> Stay
  assert.deepEqual(s3.triggers, [{ a: 1, b: 2, phase: 'stay' }]);
  const s4 = physicsStep(engine, s3.world, 1, 4); // hits wall at x=130 (min_x=130) and bounces back!
  assert.ok(s4.contacts.some((c) => c.a === 1 && c.b === 3), 'expected bounce contact with static wall');
  const dec = decodePhysicsWorld(s4.world);
  assert.equal(dec.bodies[0].vx, -20, 'elastic wall bounce reverses vx exactly');
  assert.ok(dec.bodies[0].x <= 122, 'ball separated outside wall face');

  // Re-encoding decoded world produces identical canonical bytes.
  assert.ok(same(encodePhysicsWorld(dec), s4.world));
});

test('deterministic A* pathfinding and Bresenham line-of-sight agree with independent BFS oracle', () => {
  const width = 8, height = 6;
  const cells = new Uint8Array(width * height);
  // Build an S-shaped obstacle maze.
  for (let y = 0; y < 5; y++) cells[y * width + 2] = 1;
  for (let y = 1; y < 6; y++) cells[y * width + 5] = 1;

  const start = { x: 0, y: 0 };
  const goal = { x: 7, y: 5 };
  const path = findPath(engine, { width, height, cells }, start, goal);
  assert.ok(path.length > 0);
  assert.deepEqual(path[0], start);
  assert.deepEqual(path[path.length - 1], goal);

  // Independent JS BFS shortest-path length oracle.
  const q = [[start.x, start.y, 1]];
  const seen = new Set([0]);
  let bfsLen = -1;
  while (q.length) {
    const [x, y, d] = q.shift();
    if (x === goal.x && y === goal.y) { bfsLen = d; break; }
    for (const [dx, dy] of [[0, -1], [0, 1], [-1, 0], [1, 0]]) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      const idx = ny * width + nx;
      if (cells[idx] || seen.has(idx)) continue;
      seen.add(idx);
      q.push([nx, ny, d + 1]);
    }
  }
  assert.equal(path.length, bfsLen, 'A* path length must match exact BFS shortest path length');
  for (let i = 0; i < path.length; i++) {
    assert.equal(cells[path[i].y * width + path[i].x], 0);
    if (i > 0) assert.equal(Math.abs(path[i].x - path[i - 1].x) + Math.abs(path[i].y - path[i - 1].y), 1);
  }

  assert.equal(lineOfSight(engine, { width, height, cells }, start, goal), false);
  assert.equal(lineOfSight(engine, { width, height, cells }, { x: 0, y: 0 }, { x: 1, y: 5 }), true);

  // Out-of-bounds fails closed.
  assert.throws(() => findPath(engine, { width, height, cells }, { x: 99, y: 0 }, goal), refused('OutOfBounds'));
});

test('Platformer example demonstrates gravity, grounded jump, A* drone, coin collection, win and undo', () => {
  const s = new PlatformerSession(engine, { seed: 1 });
  const r0 = hex(s.view.root);
  assert.equal(s.view.width, 480);
  assert.equal(s.view.height, 320);
  assert.equal(s.view.coins.length, 3);

  // Fall to floor -> grounded, then jump -> rises.
  for (let i = 0; i < 10; i++) s.step(PLAT_IDLE);
  assert.equal(s.view.player.grounded, true);
  const floorY = s.view.player.y;
  s.step(PLAT_JUMP);
  assert.ok(s.view.player.y < floorY);

  // Undo back to tick 0 restores exact initial root.
  while (s.view.tick > 0) s.undo();
  assert.equal(hex(s.view.root), r0);

  // One-shot autopilot finishes level, collects coins, and moves the A* drone.
  const win = platformer(engine, Array(220).fill(PLAT_AI), { seed: 1 });
  assert.equal(win.finished, true);
  assert.equal(win.won, true);
  assert.ok(win.score >= 2);
  assert.ok(win.coins.length <= 1);
  assert.notEqual(win.drone.x, s.view.drone.x);
});

test('truncated and mutated inputs to physics and Pong ABI ops fail closed without trapping', () => {
  const { state } = pongInit(engine, { seed: 5 });
  const { delta } = pongStep(engine, state, PONG_UP, PONG_AI);
  const badState = state.slice(0, state.length - 5);
  assert.throws(() => pongView(engine, badState), (e) => e instanceof Refused && e.why !== 'Trap');
  assert.throws(() => pongUndo(engine, state, delta), refused('BadTick'));
  assert.throws(() => pongScrub(engine, [[PONG_IDLE, PONG_IDLE]], 5), refused('OutOfBounds'));

  const pw = encodePhysicsWorld({
    bodies: [{ entity: 1, kind: 'dynamic', shape: 'circle', x: 10, y: 10, r: 5 }],
  });
  for (let i = 0; i < pw.length; i += 7) {
    assert.throws(() => physicsStep(engine, pw.subarray(0, i), 1, 1), (e) => e instanceof Refused && e.why !== 'Trap');
  }
  assert.throws(() => physicsStep(engine, pw, 1, 0), refused('BadInput'));
  assert.throws(() => physicsStep(engine, pw, -1, 1), refused('BadInput'));
});

test('dense overlapping triggers can be stepped again from their serialized state',()=>{
  const bodies=Array.from({length:65},(_,i)=>({entity:i+1,kind:'trigger',shape:'box',x:12,y:12,hx:5,hy:5}));
  const a=physicsStep(engine,encodePhysicsWorld({bodies}));
  assert.equal(a.triggers.length,2080);
  const b=physicsStep(engine,a.world);
  assert.equal(b.triggers.length,2080);
  assert.ok(b.triggers.every(t=>t.phase==='stay'));
});


test('practice retains a bounded window without stopping or branching the live simulation',()=>{
  for(const steps of [true,false]){
    const sim=new Practice(engine,steps,4);
    for(let n=0;n<24;n++)sim.step(0);
    assert.equal(sim.first,21);
    assert.throws(()=>sim.at(20),RangeError);
    const frame=sim.at(22);
    assert.equal(frame.tick,22);
    assert.equal(sim.step(1).tick,25);
    assert.equal(sim.at(22),frame);
    assert.deepEqual(sim.view.root,steps?platformer(engine,[...Array(24).fill(0),1]).root:pong(engine,[...Array(24).fill([0,255]),[1,255]]).root);
  }
});

test('after 300 ticks and many cache evictions, only the initial settings and inputs rebuild practice', () => {
  for (const steps of [true, false]) {
    const live = new Practice(engine, steps, 5);
    for (let tick = 0; tick < 300; tick++) live.step(tick % 5);
    const saved = JSON.parse(JSON.stringify(live.exportReplay()));
    const copy = Practice.fromReplay(engine, saved, 5);
    assert.equal(copy.view.tick, 300);
    assert.deepEqual(copy.state, live.state);
    assert.deepEqual(copy.view, live.view);
    for (let t = 296; t <= 300; t++) assert.deepEqual(copy.at(t), live.at(t));
    assert.deepEqual(copy.step(3), live.step(3));
    assert.deepEqual(copy.state, live.state);
  }
  const game = new PlatformerSession(engine, {seed: 17});
  game.step(4);
  game.step(5);
  game.undo();
  game.step(3);
  const replay = game.exportReplay();
  assert.deepEqual(replay, {seed:17, inputs:[4,3]});
  assert.deepEqual(PlatformerSession.fromReplay(engine, replay).state, game.state);
});

test('practice re-executes the exact seek prefix across checkpoint and window boundaries', () => {
  for (const steps of [true, false]) {
    const sim = new Practice(engine, steps, 35, 21);
    const original = [sim.view];
    for (let i = 0; i < 130; i++) {
      original.push(sim.step(i % 5));
      if (![32, 33, 65, 66, 67, 97, 98, 99, 130].includes(i + 1)) continue;
      const state = sim.state;
      const saved = sim.exportReplay();
      for (let t = sim.first; t <= i + 1; t++) assert.deepEqual(sim.at(t), original[t]);
      assert.deepEqual(sim.state, state);
      assert.deepEqual(sim.exportReplay(), saved);
      if (sim.first > 0) assert.throws(() => sim.at(sim.first - 1), RangeError);
    }
    const record = sim.exportReplay();
    assert.throws(() => sim.step(7), refused('BadInput'));
    assert.throws(() => sim.step(256), RangeError);
    assert.deepEqual(sim.exportReplay(), record);
    record.inputs.fill(0);
    assert.notDeepEqual(sim.exportReplay().inputs, record.inputs);
  }
});

test('batching a recorded Pong stream after rewind reads the original inputs', () => {
  const game = new PongSession(engine);
  game.stepMany([[1, 0], [2, 0]]);
  const initial = game.exportReplay();
  game.scrub(0);
  game.stepMany(game.inputs);
  assert.equal(game.cursor, 2);
  assert.deepEqual(game.exportReplay(), initial);
});

test('a Pong replay longer than one Blood batch restores through the SDK', () => {
  const game = new PongSession(engine, { winScore: 1, seed: 2 });
  game.stepMany(Array(50_001).fill([0, 0]));
  game.stepMany(Array(50_000).fill([0, 0]));
  const copy = PongSession.fromReplay(engine, game.exportReplay());
  assert.equal(copy.view.tick, 100_001);
  assert.deepEqual(copy.state, game.state);
});

test('invalid replay settings cannot change the seed or silently wrap inputs', () => {
  for (const seed of [-1, 1.5, 2 ** 32, null]) {
    assert.throws(() => new Practice(engine, false, 32, seed), RangeError);
    assert.throws(() => PlatformerSession.fromReplay(engine, { seed, inputs: [] }), RangeError);
    assert.throws(() => new PongSession(engine, { seed }), RangeError);
  }
  assert.throws(() => new Practice(engine, 1), RangeError);
  assert.throws(() => PlatformerSession.fromReplay(engine, { inputs: [] }), RangeError);
  assert.throws(() => Practice.fromReplay(engine, { steps: true, seed: 1, inputs: [,] }), RangeError);
  const game = new PlatformerSession(engine);
  game.step(1);
  const record = game.exportReplay();
  assert.throws(() => game.reset(-1), RangeError);
  assert.deepEqual(game.exportReplay(), record);
});
