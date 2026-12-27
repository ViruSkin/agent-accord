// Собрать схемы доказательств (Noir → ACIR) в circuits/<имя>/target/<имя>.json
import { writeFileSync, mkdirSync } from 'node:fs';
import { compile, createFileManager } from '@noir-lang/noir_wasm';
const only = process.argv.slice(2);
for (const name of ['transfer', 'lock', 'claim', 'ratelimit', 'person', 'groupsum', 'move', 'moveout', 'spend', 'claimtax'].filter(n => !only.length || only.includes(n))) {
  const dir = new URL(`../circuits/${name}`, import.meta.url).pathname;
  const art = await compile(createFileManager(dir), undefined, (m: string) => console.error(m), () => {});
  mkdirSync(`${dir}/target`, { recursive: true });
  writeFileSync(`${dir}/target/${name}.json`, JSON.stringify(art.program));
  console.log(`${name}: собрано`);
}
