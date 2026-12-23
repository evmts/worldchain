import assert from 'node:assert/strict';
import test from 'node:test';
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
