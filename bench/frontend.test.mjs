import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('losing the world runtime cannot yield a smaller passing build', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'worldchain-budget-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	mkdirSync(join(dir, 'bench'))
	cpSync(new URL('./frontend.mjs', import.meta.url), join(dir, 'bench/frontend.mjs'))
	cpSync(new URL('../web/', import.meta.url), join(dir, 'web'), { recursive: true })
	const run = () => spawnSync(process.execPath, ['--experimental-vm-modules', 'bench/frontend.mjs'], {
		cwd: dir, encoding: 'utf8',
	})
	const complete = run()
	assert.equal(complete.status, 0, complete.stderr)
	assert.equal(JSON.parse(complete.stdout).samples.length, 5)
	rmSync(join(dir, 'web/world.mjs'))
	const broken = run()
	assert.equal(broken.status, 1)
	assert.match(broken.stderr, /missing import.*world\.mjs/i)
	assert.equal(broken.stdout, '')
})
