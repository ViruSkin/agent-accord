// Simulation command line.
import { parseArgs } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';
import { generateWorld } from './spec.ts';
import { startSimWorld } from './world.ts';

const HELP = `accord-sim — a generated Accord world

  generate [--seed 42] [--out out/world.json]   describe the world: shops, catalogs, carriers, buyers
  world [--seed 42] [--data data/world] [--observer ws://127.0.0.1:7950/tap]
                                                 bring the world up in one process (Ctrl+C to stop);
                                                 --observer — copies of all messages go to the observer hub
`;
const { values: o, positionals: [cmd] } = parseArgs({ allowPositionals: true, options: { seed: { type: 'string' }, out: { type: 'string' }, data: { type: 'string' }, observer: { type: 'string' } } });
const seed = Number(o.seed ?? 42);
const money = (c: number) => `S$${(c / 100).toLocaleString('en-SG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

switch (cmd) {
  case 'generate': {
    const w = generateWorld({ seed });
    const out = o.out ?? 'out/world.json';
    mkdirSync(out.replace(/\/[^/]*$/, ''), { recursive: true });
    writeFileSync(out, JSON.stringify(w, null, 2) + '\n');
    console.log(`${w.city.name}, seed ${seed} → ${out}`);
    for (const s of w.shops) {
      const prices = s.listings.flatMap(l => l.variants.map(v => v.price.amount));
      console.log(`  ${s.shop.name.padEnd(36)} ${String(s.listings.length).padStart(3)} listings, ${String(prices.length).padStart(3)} variants, ${money(Math.min(...prices))} – ${money(Math.max(...prices))}  [${s.schemas.join(', ')}]  ${s.locations.map(l => l.name).join(', ')}`);
    }
    for (const c of w.carriers) console.log(`  ${c.card.name.padEnd(44)} ≤${c.card.max_weight_g / 1000} kg, side ≤${c.card.max_side_mm} mm, ${c.card.storage.join('/')}, radius ${c.card.zone.radius_m / 1000} km`);
    for (const b of w.buyers) console.log(`  ${b.name.padEnd(36)} ${b.district}`);
    break;
  }
  case 'world': {
    const w = await startSimWorld(generateWorld({ seed }), { dir: o.data ?? 'data/world', log: s => console.log('  ' + s), ...(o.observer ? { observer: o.observer } : {}) });
    console.log('\nThe world is up. Participants:');
    for (const p of w.participants) console.log(`  ${p.role.padEnd(10)} ${p.name.padEnd(44)} ${p.url}`);
    if (process.env.ACCORD_SIM_EXIT) { w.stop(); process.exit(0); }
    process.on('SIGINT', () => { w.stop(); process.exit(0); });
    process.on('SIGTERM', () => { w.stop(); process.exit(0); });
    break;
  }
  default: console.log(HELP); if (cmd) process.exit(2);
}
