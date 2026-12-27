import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { check, fingerprint } from '../tools/mobile-release.mjs';

test('the release gate rejects missing, stale, desktop, incomplete and over-budget reports', () => {
  const build = fingerprint(), root = 'a'.repeat(64);
  // Boundary values for the parser only. No device receipt is created.
  const sample = { build, physical: true, os: 'Android', model: 'fixture', browser: 'fixture', osVersion: 'fixture',
    evidence: 'fixture', blocks: 1000, fromGenesis: true, validatorRoot: root, phoneRoot: root,
    resumeVerified: true, matchSettled: true, coldMs: 29999, peakBytes: 255999999,
    storageBytes: 999999999, backgroundSeconds: 86400, backgroundBytes: 99999999 };
  assert.deepEqual(check(sample, build), []);
  assert.ok(check(null, build).length);
  for (const key of Object.keys(sample)) assert.ok(check({ ...sample, [key]: undefined }, build).length, key);
  for (const [key, value] of Object.entries({build: 'old', physical: false, os: 'macOS', blocks: 999,
    fromGenesis: false, phoneRoot: 'b'.repeat(64), resumeVerified: false, matchSettled: false, coldMs: 30000,
    peakBytes: 256000000, storageBytes: 1000000000, backgroundSeconds: 86399, backgroundBytes: 100000000})) {
    assert.ok(check({ ...sample, [key]: value }, build).length, key);
  }
  assert.ok(check({ ...sample, backgroundBytes: -1 }, build).length);
  assert.deepEqual(check({ ...sample, backgroundBytes: 0 }, build), []);
});

test('the release gate rejects malformed values even when they agree or fall within budget', () => {
  const build = 'fixture-build', root = 'a'.repeat(64);
  // Parser fixture only. No device receipt is created.
  const sample = { build, physical: true, os: 'iOS', model: 'fixture', browser: 'fixture', osVersion: 'fixture',
    evidence: 'fixture', blocks: 1000, fromGenesis: true, validatorRoot: root, phoneRoot: root,
    resumeVerified: true, matchSettled: true, coldMs: 1, peakBytes: 1,
    storageBytes: 1, backgroundSeconds: 86400, backgroundBytes: 0 };
  assert.deepEqual(check(sample, build), []);
  for (const bad of ['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), root + '\n']) {
    assert.deepEqual(check({ ...sample, validatorRoot: bad, phoneRoot: bad }, build),
      ['state root mismatch'], JSON.stringify(bad));
  }
  for (const [key, value, message] of [
    ['evidence', ' \t\n', 'missing evidence'],
    ['blocks', '1000', '1,000+ blocks from genesis required'],
    ['blocks', 1000.5, '1,000+ blocks from genesis required'],
    ['coldMs', '29999', 'cold sync must take under 30 seconds'],
    ['coldMs', 0, 'cold sync must take under 30 seconds'],
    ['peakBytes', 1.5, 'peak memory must be under 256 MB'],
    ['storageBytes', -1, 'storage must be under 1 GB'],
    ['backgroundSeconds', Infinity, '24 hours of background measurement required'],
    ['backgroundBytes', '0', 'background traffic must be under 100 MB'],
  ]) {
    assert.deepEqual(check({ ...sample, [key]: value }, build), [message], key + ': ' + String(value));
  }
});

test('direct and symlinked mobile release checks reject a missing report', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mobile-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../tools/mobile-release.mjs', import.meta.url));
  const alias = join(dir, 'release.mjs');
  symlinkSync(script, alias);
  for (const entry of [script, alias]) {
    const result = spawnSync(process.execPath, [entry], { encoding: 'utf8' });
    assert.equal(result.status, 1, entry);
    assert.match(result.stderr, /Mobile release blocked: missing device report/);
  }
});
