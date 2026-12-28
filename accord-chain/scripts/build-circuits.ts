// Build the proof circuits (Noir → ACIR) into circuits/<name>/target/<name>.json
import { writeFileSync, mkdirSync } from 'node:fs';
import { compile, createFileManager } from '@noir-lang/noir_wasm';
const only = process.argv.slice(2);
for (const name of ['transfer', 'lock', 'claim', 'ratelimit', 'person', 'groupsum', 'move', 'moveout', 'spend', 'claimtax', 'purselock', 'pursepay', 'inherit'].filter(n => !only.length || only.includes(n))) {
  const dir = new URL(`../circuits/${name}`, import.meta.url).pathname;
  const art = await compile(createFileManager(dir), undefined, (m: string) => console.error(m), () => {});
  mkdirSync(`${dir}/target`, { recursive: true });
  writeFileSync(`${dir}/target/${name}.json`, JSON.stringify(art.program));
  console.log(`${name}: built`);
}
