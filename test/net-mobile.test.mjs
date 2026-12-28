import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';
import { boot, until } from './harness.mjs';
import { hex } from '../web/world.mjs';
import { templates, practice } from '../web/studio.mjs';
import { Practice } from '../web/pong.mjs';

// Exercise both JS engines with the actual app at phone width. This is a
// compatibility check. Device battery, resident memory and radio use need hardware.
test('V8 and JavaScriptCore agree on the lobby, every template and both physics games', () =>
  boot(7485, async ({ net, player, view }) => {
    const ann = await player('ann');
    await until('map and player', () => ann.final.maps.length && ann.me);
    const chain = hex(ann.chain);
    const pairs = Array.from({ length: 64 }, (_, n) => [n % 5, (n * 3) % 5]);
    const games = templates(net.engine).map(b => hex(practice(net.engine, b, pairs, 77).root));
    const physics = [false, true].map(steps => {
      const sim = new Practice(net.engine, steps, 32, 91);
      for (const [action] of pairs) sim.step(action);
      return hex(sim.state);
    });
    const head = await until('settled head', async () => {
      const x = await view(0);
      return x.height === ann.height && x;
    });
    for (const [browserType, fast] of [[chromium, false], [webkit, true]]) {
      const browser = await browserType.launch(browserType === chromium ? { channel: process.env.CHROME_CHANNEL || undefined } : {});
      try {
        const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        let asks = 0, downloads = 0;
        page.on('dialog', async dialog => { asks++; await (fast ? dialog.accept() : dialog.dismiss()); });
        page.on('request', req => { if (req.url().endsWith('/checkpoint')) downloads++; });
        await page.goto(net.hub + '/#chain=' + chain + '&sync=checkpoint');
        const verified = async () => {
          await page.waitForFunction(root => document.body.dataset.state === root, head.state, { timeout: 15000 });
          assert.match(await page.locator('#chain').textContent(), fast ? /Checkpoint [1-9]/ : /Genesis/);
        };
        await verified();
        const got = await page.evaluate(async pairs => {
          const { Engine, hex } = await import('/world.mjs');
          const { templates, practice } = await import('/studio.mjs');
          const { Practice } = await import('/pong.mjs');
          const read = async path => new Uint8Array(await (await fetch(path)).arrayBuffer());
          const engine = await Engine.load(await read('/world.wasm'), await read('/genesis'));
          const games = templates(engine).map(b => hex(practice(engine, b, pairs, 77).root));
          const physics = [false, true].map(steps => {
            const run = Practice.fromReplay(engine, { steps, seed: 91, inputs: pairs.map(p => p[0]) });
            return hex(run.state);
          });
          return { games, physics };
        }, pairs);
        assert.deepEqual(got, { games, physics });
        await page.reload();
        await verified();
        assert.equal(asks, 1);
        assert.equal(downloads, Number(fast));
        assert.deepEqual(errors, []);
      } finally { await browser.close(); }
    }
  }));
