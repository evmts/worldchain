import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { boot, until } from './harness.mjs';
import { failWith } from './diagnostics.mjs';

const phase = (p, name) => p.waitForSelector(`body[data-phase="${name}"]`);
const root = (p) => p.locator('body').getAttribute('data-state');

test('a browser failure survives diagnostics that cannot be read', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const original = new Error('page.goto: net::ERR_CONNECTION_REFUSED');
  const closed = { locator: () => ({ textContent: async () => { throw new Error('Target page has been closed'); } }) };
  await assert.rejects(
    failWith(original, 'Browser state', [(o) => closed.locator('#status').textContent(o), () => 'Tick 3'], ['page error']),
    (e) => e === original,
  );
  assert.deepEqual(log.mock.calls[0].arguments, ['Browser state', 'unreadable: Target page has been closed', 'Tick 3', ['page error']]);
});

test('two Chromium profiles verify a match, recover and pin their first chain', { timeout: 100_000 }, () => boot(7240, async ({ net, view, down, up }) => {
  const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || undefined });
  const pages = [], errors = [];
  try {
    for (const [name, width] of [['ann', 1280], ['bob', 390]]) {
      const p = await browser.newPage({ viewport: { width, height: 870 } });
      pages.push(p);
      p.on('pageerror', (e) => errors.push(e.message));
      await p.goto(net.hub + '/#auto=' + name);
    }
    await Promise.all(pages.map((p) => phase(p, 'match')));
    for (const [i,p] of pages.entries()) {
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.equal(await p.locator('#mode').textContent(), 'Gem Rush');
      if (process.env.SHOTS) await p.screenshot({path: process.env.SHOTS + '/game-' + i + '.png', fullPage: true});
    }
    // One player restores the in-progress match from IndexedDB, then both reconnect
    // to a fresh hub process. No auto controls are needed to complete a match.
    const [a,b] = pages;
    const tick = async (p) => Number((await p.locator('#status').textContent()).match(/Tick (\d+)/)?.[1]);
    await until('first six signed ticks', async () => (await tick(a)) >= 6);
    await a.evaluate(() => history.replaceState(null, '', '/'));
    await a.reload();
    await phase(a,'match');
    const before = await tick(a);
    assert.ok(before >= 5);
    await down('hub');
    await up('hub');
    await until('play after the hub restarts', async () => (await tick(a)) > before && (await tick(b)) > before);
    await a.keyboard.press('ArrowLeft');
    await b.getByRole('button', { name: 'Up', exact: true }).click();
    await Promise.all(pages.map((p) => phase(p, 'settled')));
    for (const p of pages) assert.match(await p.locator('#status').textContent(), /Last match settled/);
    await until('two clients and all four validators on one finalized root', async () => {
      const validators = await Promise.all([0,1,2,3].map(view));
      const state = await root(a);
      return state && state === await root(b) && validators.every((v) => v.state === state);
    }, 30_000);
    const names = await a.locator('#players').innerText();
    assert.match(names,/ann/);
    assert.match(names,/bob/);
    await a.reload();
    await phase(a,'lobby');
    await until('recover score after restart', async () => await root(a) === await root(b));
    assert.equal(await a.locator('#players').innerText(),names);

    // A second real devnet has different keys and history even at the same origin.
    await boot(7250, async ({ net: other }) => {
      await a.route('**/genesis', (r) => r.fulfill({body: Buffer.from(other.genesis)}));
      await a.reload();
      await phase(a, 'unavailable');
      assert.match(await a.locator('#status').textContent(), /different chain/);
      await a.unroute('**/genesis');
    });
    await a.route('**/world.wasm', (r) => r.fulfill({body: Buffer.from('truncated')}));
    await a.reload();
    await phase(a, 'unavailable');
    assert.match(await a.locator('#status').textContent(), /does not match genesis/);
    assert.deepEqual(errors,[]);
  } catch (e) {
    await failWith(e, 'Browser state', pages.map((p) => (o) => p.locator('#status').textContent(o)), errors);
  } finally { await browser.close(); }
}, { epochMs: 350, tickMs: 85 }));
