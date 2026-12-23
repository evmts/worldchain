# Deterministic 2D Physics, ECS Scene Layer, Pong & Platformer

Reusable game-engine facilities implemented in Anomaly Blood and compiled into `world.wasm` with zero host imports and zero floating-point arithmetic.

## Modules

| File | Responsibility |
| --- | --- |
| `src/physics.blood` | Q16.16 fixed-point math (`Vec2`, integer `isqrt_u64`/`fx_sqrt`), `Body` (`Static`, `Kinematic`, `Dynamic`, `Trigger`), `Box`/`Circle` narrow-phase collisions, `SpatialGrid` broad-phase indexing, persistent `Enter`/`Stay`/`Exit` trigger tracking, substepped `PhysicsWorld`, deterministic 4-way A* `find_path` and integer Bresenham `line_of_sight`. |
| `src/scene.blood` | Reusable layer over `world.ecs.World`: typed `i32`/`u32` accessors, canonical ascending multi-table queries (`query_2`, `query_3`, `query_with`), tick-stamped change detection (`query_changed`), reversible per-tick `SceneDelta` logs (`apply_forward` / `apply_backward`), and dirty-table `incremental_root()` bit-identical to `World.root()`. |
| `src/pong.blood` | Reference Pong match (`640x400` px) on `world.ecs.World` + `world.scene.Scene` + `world.physics`: two paddles, serve countdown, Circle-vs-Box bounces with hit-offset angle deflection, paddle spin, rally speed-up, trigger goal sensors, deterministic AI (`255`), delta undo and scrubbing. |
| `src/platformer.blood` | Secondary reference game (`480x320` px) proving cross-genre engine reuse: gravity, AABB platforms, coyote-time jumping, trigger coins (ECS despawn/respawn under undo), hazards, goal flag, A*-guided patrol drone and autopilot. |
| `web/pong.mjs` | Pure browser-compatible ESM bindings exposing `pong(engine, inputs)`, incremental `PongSession`, standalone physics/pathfinding helpers and `PlatformerSession`. |

## Determinism Rules

- **No floating-point types:** All coordinates, velocities, normals, penetration depths, gravity and restitution values are Q16.16 signed `i32` values (`65536 = 1.0` display pixel), clamped to symmetric `[-2_147_483_647, 2_147_483_647]` so negation and subtraction cannot trap.
- **Canonical ordering:** Bodies are ordered by ascending `entity` ID. `SpatialGrid.query_aabb` and `SpatialGrid.candidate_pairs` sort and deduplicate before returning, so collision and trigger events are identical to an O(n^2) brute-force check regardless of grid layout.
- **Canonical A* tie-breaking:** Open-set nodes order strictly by `(f_score, h_score, cell_index)` with fixed cardinal expansion order (Up, Down, Left, Right).
- **Incremental root parity:** `Scene.incremental_root()` caches per-table `wc/table` digests and only rehashes dirty tables and entity sets, producing the exact 32-byte `wc/state` root of `world.ecs.World.root()`.

## Scene delta replay

Each overwritten or deleted row carries its previous bytes and optional change tick. Undo restores the original tick even across long gaps, multiple writes in one tick, and despawns. An unstamped row from `Scene.from_world` stays unstamped after undo. A stamp at tick zero remains distinct. The ECS root covers the world tables and omits change stamps, so replay tests also compare serialized state and `query_changed` results.

The opaque delta blob uses operation tags 5 and 6 for put and delete. Older tags 3 and 4 lack prior stamps and are rejected. Regenerate those deltas by replaying recorded inputs. Game state snapshots, input replays and ABI opcodes are unchanged.

## ABI Opcodes (`80..98`)

All opcodes go through the existing `wc_call` door in `src/abi.blood`. Invalid inputs, truncated payloads, trailing bytes or malformed encodings fail closed with `world.codec.Reject`.

| Op | Name | Summary |
| --- | --- | --- |
| `80` | `pong_init` | `(seed, win_score) -> state, view` |
| `81` | `pong_step` | `(state, in_a, in_b) -> state, delta, view` |
| `82` | `pong_step_many` | `(state, count, [in_a, in_b]*) -> state, view` |
| `83` | `pong_view` | `(state) -> view` |
| `84` | `pong_undo` | `(state, delta) -> prev_state, view` |
| `85` | `pong_scrub` | `(seed, win_score, target_tick, count, [in_a, in_b]*) -> state, view` |
| `86` | `pong_apply_delta` | `(state, delta) -> next_state, view` |
| `87` | `physics_step` | `(world, dt_fx, substeps) -> world, contacts, triggers` |
| `88` | `physics_query_aabb` | `(world, min_x, min_y, max_x, max_y) -> entities` |
| `89` | `physics_find_path` | `(width, height, cells, sx, sy, gx, gy) -> path` |
| `90` | `physics_line_of_sight` | `(width, height, cells, x0, y0, x1, y1) -> visible(u8)` |
| `91` | `pong_query` | `(state, required_types, excluded_types) -> entities` |
| `92` | `pong_changed` | `(state, required_types, changed_types, since_tick) -> entities` |
| `93` | `pong_roots_verify` | `(state) -> incremental_root(32), full_root(32), last_rehashed(u32)` |
| `94` | `platformer_init` | `(seed) -> state, view` |
| `95` | `platformer_step` | `(state, input) -> state, delta, view` |
| `96` | `platformer_step_many` | `(state, count, [input]*) -> state, view` |
| `97` | `platformer_view` | `(state) -> view` |
| `98` | `platformer_undo` | `(state, delta) -> prev_state, view` |

## Browser Usage (`web/pong.mjs`)

```js
import { pong, PongSession, PONG_UP, PONG_DOWN, PONG_AI } from './pong.mjs';

// One-shot deterministic replay: returns { width, height, paddles, ball, scores, tick, ... }
const frame = pong(engine, [[PONG_UP, PONG_AI], [PONG_DOWN, PONG_AI]]);

// Incremental play with bot practice, undo and scrubbing:
const session = new PongSession(engine, { seed: 7, winScore: 7 });
const v1 = session.step(PONG_UP, PONG_AI);
const v2 = session.step(PONG_IDLE, PONG_AI);
const back = session.undo();    // exact tick 1 state via SceneDelta
const at0 = session.scrub(0);   // instant seek without discarding recorded history
```

**Experimental reference code.** Intended for local development and testing; not audited for production deployment.

## Replaying practice

The arcade records one player input byte per accepted tick, including idle ticks. Pong uses the built-in opponent. The renderer keeps sparse checkpoints for the seek window. A seek replays at most 31 inputs from the nearest checkpoint. The log survives eviction of the checkpoints. Arcade practice lives in memory for the current run. SDK consumers can keep an export across reloads.

```js
import { Practice } from './pong.mjs';

const run = new Practice(engine, true); // Sky Steps. Omit true for Pong.
for (const input of [4, 4, 0, 6, 4]) run.step(input);
const events = JSON.stringify(run.exportReplay());
const copy = Practice.fromReplay(engine, JSON.parse(events));
```

Only the game choice, seed and ordered actions are needed. Use the same engine version. The Blood tick functions rebuild velocities, collisions, scores and change stamps. The format carries no private keys, frame timestamps, world snapshots or deltas. Local recordings are unsigned and do not prove a score to validators.

`PlatformerSession.exportReplay()` records the current branch as seed and inputs. `PlatformerSession.fromReplay(engine, recording)` restores it. In `PongSession`, seeking preserves the future until a new input succeeds.
