import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { editor } from '../web/arcade.mjs';
import { describe, practice } from '../web/studio.mjs';
import { cart, change, draft, engine, view } from './studio-workflow-fixture.mjs';

// Only supply the controls the editor binds. All edits and previews use the
// shipped engine. Canvas calls have no visible output in this offline harness.
const noop = () => {};
const context = {
  save: noop, scale: noop, beginPath: noop, roundRect: noop, fill: noop,
  translate: noop, rotate: noop, restore: noop, strokeRect: noop,
};
function control() {
  return {
    children: [], dataset: {}, classList: { toggle: noop },
    append(...items) { this.children.push(...items); },
    add(option) { this.children.push(option); },
    checkValidity() { return true; },
  };
}

const originalGlobals = ['document', 'Option'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
async function mount(t, { stored, put } = {}) {
  const controls = new Map();
  const get = id => {
    if (!controls.has(id)) controls.set(id, control());
    return controls.get(id);
  };
  const document = { getElementById: get, createElement: control, activeElement: null };
  t.after(() => {
    for (const [key, descriptor] of originalGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  globalThis.document = document;
  globalThis.Option = class {
    constructor(text, value) { this.text = text; this.value = value; }
  };
  const canvas = get('editor');
  Object.assign(canvas, {
    width: 640, height: 640, getContext: () => context,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 400, height: 200 }),
    focus() { document.activeElement = canvas; },
    setPointerCapture(id) { canvas.captured = id; },
  });
  const writes = [], notices = [], previews = [], published = [];
  const store = {
    async get(key) { assert.equal(key, 'draft'); return stored; },
    async put(key, value) {
      writes.push({ key, value });
      await put?.(key, value);
    },
  };
  const instance = await editor(engine, store, {
    notify: text => notices.push(text), play: bytes => previews.push(bytes), publish: bytes => published.push(bytes),
  });
  await flush();
  const field = key => get('fields').children.find(label => label.children[0].id === 'field-' + key).children[0];
  const tool = name => get('tools').children.find(button => button.textContent === name);
  function set(key, value) {
    const input = field(key);
    if (input.type === 'checkbox') input.checked = value;
    else if (input.type === 'number') input.valueAsNumber = value;
    else input.value = value;
    input.onchange();
  }
  const key = key => canvas.onkeydown({ key, preventDefault: noop });
  const latest = () => view(writes.at(-1).value);
  return { ...instance, get, field, tool, set, key, canvas, writes, notices, previews, published, latest };
}

test('a fresh editor lists the templates and persists the first editable game', async t => {
  const ui = await mount(t);
  const choices = ui.get('template').children.filter(o => !o.hidden);
  assert.deepEqual(choices.map(o => o.text), ui.library.map(bytes => describe(engine, bytes).name));
  assert.equal(ui.get('template').selectedIndex, 0);
  assert.equal(ui.writes[0].key, 'draft');
  assert.deepEqual(ui.latest().bytes, ui.library[0]);
  assert.equal(ui.get('validation').dataset.saved, 'true');
});

for (const renamed of [false, true]) {
  test(`reopen ${renamed ? 'a renamed draft' : 'the second template'} and select the first template directly`, async t => {
    const ui = await mount(t);
    ui.get('template').value = '1';
    ui.get('template').onchange();
    if (renamed) ui.set('name', 'Ice Remix');
    await flush();
    assert.equal(ui.get('validation').dataset.saved, 'true');
    const reopened = await mount(t, { stored: ui.writes.at(-1).value });
    const chooser = reopened.get('template');
    const selected = chooser.children[chooser.selectedIndex];
    assert.equal(selected.text, renamed ? 'Custom draft' : describe(engine, ui.library[1]).name);
    assert.ok(!selected.hidden);
    reopened.get('preview').onclick();
    assert.deepEqual(reopened.previews[0], ui.latest().bytes);
    const digest = reopened.get('digest').textContent;
    assert.notEqual(selected.value, '0');
    chooser.value = '0';
    chooser.onchange();
    await flush();
    assert.notEqual(reopened.get('digest').textContent, digest);
    assert.deepEqual(reopened.latest().bytes, ui.library[0]);
    assert.equal(chooser.selectedIndex, 0);
  });
}

test('restoring a draft resumes its available redo operation without an eager write', async t => {
  const stored = change(draft(), { version: 8 }, { undo: true });
  const ui = await mount(t, { stored });
  assert.equal(ui.writes.length, 0);
  assert.equal(ui.tool('Undo').disabled, true);
  assert.equal(ui.tool('Redo').disabled, false);
  ui.tool('Redo').onclick();
  await flush();
  assert.equal(ui.latest().spec.version, 8);
  assert.equal(ui.tool('Redo').disabled, true);
});

test('a draft from an incompatible format is preserved separately before a fresh game opens', async t => {
  const stored = Uint8Array.of(1, 2, 3);
  const ui = await mount(t, { stored });
  assert.deepEqual(ui.writes, [{ key: 'draft-recovery', value: stored }]);
  assert.match(ui.notices[0], /Incompatible draft preserved/);
  ui.get('preview').onclick();
  assert.deepEqual(ui.previews[0], ui.library[0]);
});

test('changing the template resets previous editing history', async t => {
  const ui = await mount(t);
  ui.set('name', 'Renamed');
  ui.get('template').value = '1';
  ui.get('template').onchange();
  await flush();
  assert.equal(ui.tool('Undo').disabled, true);
  assert.deepEqual(ui.latest().bytes, ui.library[1]);
});

test('rule controls enable only the choices that fit the current game', async t => {
  const ui = await mount(t);
  assert.equal(ui.field('caught').disabled, true);
  ui.set('meet', 'chase');
  assert.equal(ui.field('caught').disabled, false);
  assert.equal(ui.field('caught').value, 3);
  ui.set('marks', 'contest');
  assert.equal(ui.field('refill').checked, false);
  assert.equal(ui.field('refill').disabled, true);
  ui.tool('Undo').onclick();
  assert.equal(ui.field('refill').disabled, false);
  assert.equal(ui.field('refill').checked, true);
  await flush();
});

test('a non-integral number is restored before it can reach the draft store', async t => {
  const ui = await mount(t, { stored: draft() });
  ui.set('points', 1.5);
  await flush();
  assert.deepEqual(ui.notices, ['Check Points']);
  assert.equal(ui.field('points').value, 1);
  assert.deepEqual(ui.writes, []);
});

test('fatal validation disables all cartridge actions until the edit is undone', async t => {
  const ui = await mount(t);
  ui.set('name', '');
  for (const id of ['preview', 'download', 'deploy']) assert.equal(ui.get(id).disabled, true);
  assert.match(ui.get('validation').textContent, /name/);
  ui.tool('Undo').onclick();
  for (const id of ['preview', 'download', 'deploy']) assert.equal(ui.get(id).disabled, false);
  await flush();
  assert.deepEqual(ui.latest().bytes, ui.library[0]);
});

test('a warning leaves preview enabled and forwards the edited cartridge', async t => {
  const ui = await mount(t, { stored: draft() });
  ui.tool('Floor').onclick();
  ui.key('ArrowRight');
  ui.key(' ');
  assert.match(ui.get('validation').textContent, /closer/);
  assert.equal(ui.get('preview').disabled, false);
  ui.get('preview').onclick();
  await flush();
  assert.deepEqual(ui.previews[0], ui.latest().bytes);
  assert.equal(practice(engine, ui.previews[0]).gems.length, 1);
});

test('a scaled pointer drag coalesces repeated cells and ignores outside moves', async t => {
  const ui = await mount(t, { stored: draft() });
  const { canvas } = ui;
  canvas.onpointerdown({ pointerId: 7, clientX: 115, clientY: 50 });
  canvas.onpointermove({ clientX: 165, clientY: 50 });
  canvas.onpointermove({ clientX: 115, clientY: 50 });
  canvas.onpointermove({ clientX: 410, clientY: 50 });
  assert.equal(canvas.captured, 7);
  await flush();
  assert.equal(ui.writes.length, 0);
  canvas.onlostpointercapture();
  await flush();
  assert.equal(ui.writes.length, 1);
  assert.deepEqual(ui.latest().spec.tiles.flatMap((tile, i) => tile === 1 ? [i] : []), [10, 11]);
  assert.equal(ui.latest().undo, 1);
  ui.tool('Undo').onclick();
  await flush();
  assert.deepEqual(ui.latest().bytes, cart());
});

test('keyboard painting wraps to the previous row at the first cell', async t => {
  const ui = await mount(t, { stored: draft() });
  ui.key('ArrowUp');
  ui.tool('Gem').onclick();
  ui.key(' ');
  await flush();
  assert.equal(ui.latest().spec.tiles[56], 4);
});

test('preview and publish callbacks receive the same updated game', async t => {
  const ui = await mount(t, { stored: draft() });
  ui.set('rival', true);
  ui.set('version', 257);
  ui.get('preview').onclick();
  ui.get('deploy').onclick();
  await flush();
  assert.deepEqual(ui.previews, [cart({ rival: true, version: 257 })]);
  assert.deepEqual(ui.published, ui.previews);
});

test('importing an edited game with the same name as a template shows a custom draft', async t => {
  const ui = await mount(t);
  const bytes = cart({ name: describe(engine, ui.library[0]).name, motion: 'wrap', version: 12 });
  const input = ui.get('file');
  input.files = [{ size: bytes.length, arrayBuffer: async () => bytes.slice().buffer }];
  await input.onchange();
  await flush();
  assert.equal(input.value, '');
  const chooser = ui.get('template');
  assert.equal(chooser.children[chooser.selectedIndex].text, 'Custom draft');
  assert.equal(ui.field('motion').value, 'wrap');
  assert.deepEqual(ui.latest().bytes, bytes);
});

test('oversized imports leave the previous draft selected without reading the body', async t => {
  const ui = await mount(t, { stored: draft() });
  const input = ui.get('file');
  input.files = [{ size: 513, arrayBuffer: () => assert.fail('unexpected file read') }];
  await input.onchange();
  assert.match(ui.notices[0], /512 bytes/);
  assert.equal(ui.field('name').value, 'Corner Run');
  assert.deepEqual(ui.writes, []);
});

test('a failed store write is reported and later edits still persist', async t => {
  let first = true;
  const ui = await mount(t, { stored: draft(), put: () => {
    if (first) { first = false; throw new Error('Storage unavailable'); }
  } });
  ui.set('name', 'First');
  await flush();
  assert.deepEqual(ui.notices, ['Storage unavailable']);
  assert.equal(ui.get('validation').dataset.saved, 'false');
  ui.set('name', 'Second');
  await flush();
  assert.equal(ui.latest().spec.name, 'Second');
  assert.equal(ui.get('validation').dataset.saved, 'true');
});

test('finishing an earlier write cannot mark a later draft as saved', async t => {
  const pending = [];
  const ui = await mount(t, { stored: draft(), put: () => new Promise(resolve => pending.push(resolve)) });
  ui.set('name', 'First');
  ui.set('name', 'Second');
  await flush();
  assert.equal(ui.writes.length, 1);
  pending.shift()();
  await flush();
  assert.equal(ui.writes.length, 2);
  assert.equal(ui.get('validation').dataset.saved, 'false');
  pending.shift()();
  await flush();
  assert.equal(ui.get('validation').dataset.saved, 'true');
  assert.deepEqual(ui.writes.map(entry => view(entry.value).spec.name), ['First', 'Second']);
});
