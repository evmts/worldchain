import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// Load the real scheduling and health handlers without a Workers runtime or a staged build.
const stubs = new Map([
  ['cloudflare:workers', 'export class DurableObject {}'],
  ['../world.wasm', 'export default null'],
  ['../.cloud/build.mjs', 'export default {artifact:"test"}'],
]);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (!stubs.has(specifier)) return next(specifier, context);
    return {url:'data:text/javascript,' + encodeURIComponent(stubs.get(specifier)), shortCircuit:true};
  },
});
const { Replica } = await import('../cloud/worker.mjs').finally(() => hooks.deregister());

function fixture() {
  const writes = [], tasks = [];
  const storage = { setAlarm(due) {
    const write = Promise.withResolvers();
    writes.push({due, ...write});
    return write.promise;
  }};
  const replica = Object.assign(Object.create(Replica.prototype), {
    ctx:{ storage, waitUntil:task => tasks.push(task) },
    loading:Promise.resolve(),
    node:{ view:() => ({pool:1, chain:[1], hash:[2]}) },
    engine:{ tables:() => ({}), roots:() => ({state:[3]}) },
    runtime:{ receive() {} },
  });
  const read = async path => (await replica.fetch(new Request('https://play.example' + path))).json();
  return {replica, writes, tasks, read};
}

test('a rejected alarm releases its deadline and reports only the failure count', async () => {
  const {replica, writes, tasks, read} = fixture();
  const before = await read('/health');
  replica.schedule();
  replica.schedule();
  assert.equal(writes.length, 1);
  assert.equal(tasks.length, 1);
  writes[0].reject(Error('private storage details'));
  await tasks[0];
  assert.equal(before.alarmFailures, 0);
  for (const path of ['/health', '/view']) {
    assert.deepEqual(await read(path), {...before, alarmFailures:1});
  }
  replica.schedule();
  assert.equal(writes.length, 2);
  writes[1].resolve();
  await tasks[1];
  replica.schedule();
  assert.equal(writes.length, 2);
  assert.equal((await read('/health')).alarmFailures, 1);
});

test('a late rejection cannot clear a newer, earlier alarm', async t => {
  t.mock.method(Date, 'now', () => 10000);
  const {replica, writes, tasks, read} = fixture();
  replica.schedule();
  replica.operator = { active:() => true };
  replica.schedule();
  assert.ok(writes[1].due < writes[0].due);
  writes[1].resolve();
  await tasks[1];
  writes[0].reject(Error('superseded'));
  await tasks[0];
  replica.schedule();
  assert.equal(writes.length, 2);
  assert.equal((await read('/health')).alarmFailures, 1);
});

test('a delivered alarm permits another write and failures accumulate per replica', async () => {
  const {replica, writes, tasks, read} = fixture();
  replica.schedule();
  writes[0].resolve();
  await tasks[0];
  await replica.alarm();
  writes[1].reject(Error('storage unavailable'));
  await tasks[1];
  replica.schedule();
  writes[2].reject(Error('still unavailable'));
  await tasks[2];
  assert.equal((await read('/health')).alarmFailures, 2);
  assert.equal((await fixture().read('/health')).alarmFailures, 0);
});
