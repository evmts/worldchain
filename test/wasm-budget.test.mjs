import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { engine, seatGame, playOut } from './solo.mjs';
import { assemble, IDLE, native, blood, inputs } from './cart.mjs';
import { rng } from './ref.mjs';
import { describe, practice } from '../web/studio.mjs';
import { audit } from '../host/node.mjs';
import { Refused, SETTLED } from '../web/world.mjs';

test('static instruction budget includes every call, with a boundary at 4096', () => {
  const pad = Array(30).fill([0x41, 0, 0x1a]).flat();
  // 65 * (call + 60 instructions + end) + 60 + five gets + end.
  const cart = extra => assemble([
    { params: [], results: [], code: pad },
    { ...IDLE, code: [...Array(65).fill([0x10, 0]).flat(), ...pad.slice(0, -1), ...extra, 0x1a, ...IDLE.code] },
  ]);
  const exact = cart([]), over = cart([0x45]); // i32.eqz
  assert.ok(WebAssembly.validate(over));
  assert.equal(describe(engine, exact).cost, 4096);
  assert.throws(() => describe(engine, over), e => e instanceof Refused && e.why === 'BadMap');
  const x = inputs(rng(817));
  assert.deepEqual(blood(exact, x), native(exact)(x));
  assert.ok(practice(engine, exact, Array(64).fill([0, 0])).finished);
  // Exercise the real settlement path as well. A 64-tick run reaches the
  // static bound on every tick, including each repeated helper call.
  const chain = seatGame(exact);
  const session = playOut(chain.session(), () => [0, 0]);
  chain.send(engine.sessionSettle(session));
  chain.advance(1);
  assert.equal(chain.lobby().leases[0].status, SETTLED);
  assert.deepEqual(audit(engine, chain.genesis, chain.certs).final, chain.view().final);
});

test('the engine build gate rejects floating point, start functions, imports and unbounded memory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'worldchain-wasm-'));
  const file = join(dir, 'test.wasm');
  function check(wat) {
    execFileSync('wat2wasm', ['-', '-o', file], {input: wat});
    execFileSync(process.execPath, ['tools/check-engine.mjs', file], { stdio: 'pipe' });
  }
  try {
    check('(module (memory 1 1024) (data (i32.const 0) "f32"))');
    assert.throws(() => check('(module (memory 1 1024) (func f32.const 0 drop))'), /unsupported engine feature/);
    assert.throws(() => check('(module (memory 1 1024) (func) (start 0))'), /unsupported engine feature/);
    assert.throws(() => check('(module (import "host" "clock" (func)) (memory 1 1024))'), /imports a host/);
    assert.throws(() => check('(module (memory 1))'), /bounded 64 MiB/);
    assert.throws(() => check('(module (memory 1 1025))'), /bounded 64 MiB/);
  } finally { rmSync(dir, { recursive: true }); }
});
