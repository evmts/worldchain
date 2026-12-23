import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { authorized } from '../cloud/access.mjs';

test('hosted playtest requires HTTPS and a configured invitation even with the local flag', () => {
  const env = { LOCAL: 'true', PLAYTEST_PASSWORD: randomBytes(24).toString('base64') };
  const check = (origin, config, credential) => authorized(new Request(origin, {
    headers: credential ? {authorization: 'Basic ' + Buffer.from(credential).toString('base64')} : {}
  }), config);
  const invitation = 'player:' + env.PLAYTEST_PASSWORD;
  for (const host of ['https://play.example', 'https://localhost.example']) {
    assert.equal(check(host, env), false);
    assert.equal(check(host, {}, invitation), false);
    assert.equal(check(host, env, 'player:wrong'), false);
    assert.equal(check(host, env, invitation), true);
    assert.equal(check(host.replace('https:', 'http:'), env, invitation), false);
  }
  for (const host of ['http://localhost', 'http://127.0.0.1']) {
    assert.equal(check(host, {}), false);
    assert.equal(check(host, {LOCAL:'true'}), true);
  }
});
