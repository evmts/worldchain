// Inspect the compiler output, independently of the Blood cartridge validator.
// Parse with WABT so strings and embedded constants cannot masquerade as instructions.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const file = process.argv[2];
const bytes = readFileSync(file);
const module = new WebAssembly.Module(bytes);
if (WebAssembly.Module.imports(module).length) throw Error('engine imports a host capability');
if (bytes.length > 2 * 1024 * 1024) throw Error('engine exceeds 2 MiB download budget');
const wat = execFileSync('wasm2wat', ['--no-debug-names', file], {
  encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
});
let memories = 0;
for (const line of wat.split('\n')) {
  const s = line.trim();
  if (s.startsWith('(data ') || s.startsWith('(export ')) continue;
  if (/f32|f64|relaxed|atomic|shared|^\(start\b/.test(s)) throw Error('unsupported engine feature: ' + s.slice(0, 120));
  if (s.startsWith('(memory ')) {
    memories++;
    if (!/^\(memory \(;0;\) \d+ 1024\)$/.test(s)) throw Error('expected one bounded 64 MiB memory');
  }
}
if (memories !== 1) throw Error('missing engine memory');
console.log('Engine verified: no imports, start function, floating point, relaxed SIMD or threads, 64 MiB linear memory cap');
