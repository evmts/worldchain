// Publication gate. Measurements are reviewed device-lab inputs, not synthetic
// numbers from the test suite. A desktop can verify the report, never issue one.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
export function fingerprint() {
  const h = createHash('sha256');
  const files = ['world.wasm', 'wrangler.jsonc', ...['cloud','host', 'web'].flatMap(dir =>
    readdirSync(new URL(dir, root)).sort().map(f => dir + '/' + f))];
  for (const name of files) {
    const bytes = readFileSync(new URL(name, root));
    h.update(name + '\0' + bytes.length + '\0').update(bytes);
  }
  return h.digest('hex');
}

export function check(r, digest) {
  const errors = [];
  const need = (test, message) => { if (!test) errors.push(message); };
  need(r?.build === digest, 'stale build');
  need(r?.physical === true && ['Android', 'iOS'].includes(r.os), 'physical phone required');
  for (const field of ['model','osVersion','browser','evidence']) {
    need(typeof r?.[field] === 'string' && r[field].trim(), 'missing ' + field);
  }
  const integer = k => Number.isSafeInteger(r?.[k]) && r[k] > 0;
  need(integer('blocks') && r.blocks >= 1000 && r.fromGenesis === true, '1,000+ blocks from genesis required');
  need(/^[a-f0-9]{64}$/.test(r?.validatorRoot) && r.validatorRoot === r.phoneRoot, 'state root mismatch');
  need(r?.resumeVerified === true && r.matchSettled === true, 'resume and settlement required');
  need(integer('coldMs') && r.coldMs < 30000, 'cold sync must take under 30 seconds');
  need(integer('peakBytes') && r.peakBytes < 256000000, 'peak memory must be under 256 MB');
  need(integer('storageBytes') && r.storageBytes < 1000000000, 'storage must be under 1 GB');
  need(integer('backgroundSeconds') && r.backgroundSeconds >= 86400, '24 hours of background measurement required');
  need(Number.isSafeInteger(r?.backgroundBytes) && r.backgroundBytes >= 0 && r.backgroundBytes < 100000000,
    'background traffic must be under 100 MB');
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const build = fingerprint();
  console.log('Worldchain mobile build', build);
  try {
    if (!process.argv[2]) throw Error('missing device report, see docs/mobile.md');
    const errors = check(JSON.parse(readFileSync(process.argv[2], 'utf8')), build);
    if (errors.length) throw Error(errors.join(', '));
    console.log('Device report meets mobile budgets. Review the supporting measurements before publishing.');
  } catch (error) {
    console.error('Mobile release blocked:', error.message);
    process.exitCode = 1;
  }
}
