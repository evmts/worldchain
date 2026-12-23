// Assets are an allowlist. Never send the working directory to the CDN.
import { mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
process.chdir(fileURLToPath(new URL('../',import.meta.url)));
const output = '.cloud/public';
rmSync(output, { recursive:true, force:true });
mkdirSync(output, { recursive:true });
const hash = createHash('sha256');
const files = ['world.wasm', ...readdirSync('web').filter(n=>/^[a-z]+\.(css|mjs|html)$/.test(n)).sort()];
for (const name of files) {
  const bytes = readFileSync(name === 'world.wasm' ? name : 'web/' + name);
  hash.update(name+'\0'+bytes.length+'\0').update(bytes);
  writeFileSync(output+'/'+name, bytes);
}
const artifact = createHash('sha256').update(readFileSync('world.wasm')).digest('hex');
const build = { artifact, shell:hash.digest('hex'), files };
writeFileSync('.cloud/build.mjs', 'export default '+ JSON.stringify(build)+';\n');
console.log('Staged', files.length, 'assets. Engine',artifact);
