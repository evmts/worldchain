// Run with Node 24+ and --experimental-vm-modules. No application code is evaluated.
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SourceTextModule } from 'node:vm'
import { gzipSync } from 'node:zlib'

process.chdir(fileURLToPath(new URL('../', import.meta.url)))
const root = 'web'
const limits = { rawBytes: 200_192, gzipBytes: 69_632, parseCpuMs: 20 }

function collect(dir, assets) {
	for (const item of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, item.name)
		if (item.isDirectory()) collect(path, assets)
		if (!item.isFile()) continue
		const ext = extname(item.name).toLowerCase()
		if (!['.js', '.mjs', '.css', '.html', '.wasm'].includes(ext)) continue
		const bytes = readFileSync(path)
		assets.push({ path, ext, bytes, gzip: gzipSync(bytes, { level: 6 }).length })
	}
}

const assets = []
collect(root, assets)
assets.sort((a, b) => a.path.localeCompare(b.path))
const sources = assets
	.filter(({ ext }) => ext === '.js' || ext === '.mjs')
	.map(({ path, bytes }) => ({ path, text: bytes.toString('utf8') }))
if (!sources.some(({ text }) => text.trim())) throw new Error(`No JavaScript in ${root}`)

// Unique source strings prevent V8 from reusing compilation results between rounds.
function measure(round) {
	const inputs = sources.map(({ text }) => `${text}\n// benchmark round ${round}\n`)
	const start = process.cpuUsage()
	const modules = inputs.map((text, i) => new SourceTextModule(text, { identifier: sources[i].path }))
	const { user, system } = process.cpuUsage(start)
	if (!modules.every((m) => m.status === 'unlinked')) throw new Error('Unexpected module state')
	if (round === 0) {
		// Check the static imports once, outside all timed rounds. Never execute browser code.
		const files = new Set(sources.map(({ path }) => path))
		for (const module of modules) {
			const imports = module.moduleRequests?.map(({ specifier }) => specifier) ?? module.dependencySpecifiers
			for (const specifier of imports) {
				if (specifier.startsWith('.') && !files.has(join(dirname(module.identifier), specifier))) {
					throw new Error(`Missing import ${specifier} from ${module.identifier}`)
				}
			}
		}
	}
	return (user + system) / 1000
}

measure(0)
const samples = Array.from({ length: 5 }, (_, i) => measure(i + 1))
const totals = {
	rawBytes: assets.reduce((sum, asset) => sum + asset.bytes.length, 0),
	gzipBytes: assets.reduce((sum, asset) => sum + asset.gzip, 0),
	parseCpuMs: [...samples].sort((a, b) => a - b)[2],
}
const largest = assets.sort((a, b) => b.gzip - a.gzip).slice(0, 5).map(({ path, gzip }) => ({ path, gzip }))
console.log(JSON.stringify({ root, node: process.version, files: assets.length, scripts: sources.length, totals, limits, samples, largest }))
for (const key of Object.keys(limits)) {
	if (totals[key] > limits[key]) {
		console.error(`${key} exceeds the frontend budget by ${totals[key] - limits[key]} (${totals[key]} > ${limits[key]})`)
		process.exitCode = 1
	}
}
