// Командная строка симуляции.
import { parseArgs } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';
import { generateWorld } from './spec.ts';
import { startSimWorld } from './world.ts';

const HELP = `aox-sim — сгенерированный мир AOX

  generate [--seed 42] [--out out/world.json]   описание мира: магазины, каталоги, перевозчики, покупатели
  world [--seed 42] [--data data/world]          поднять мир в одном процессе (Ctrl+C — остановить)
`;
const { values: o, positionals: [cmd] } = parseArgs({ allowPositionals: true, options: { seed: { type: 'string' }, out: { type: 'string' }, data: { type: 'string' } } });
const seed = Number(o.seed ?? 42);
const rub = (k: number) => `${(k / 100).toLocaleString('ru-RU')} ₽`;

switch (cmd) {
  case 'generate': {
    const w = generateWorld({ seed });
    const out = o.out ?? 'out/world.json';
    mkdirSync(out.replace(/\/[^/]*$/, ''), { recursive: true });
    writeFileSync(out, JSON.stringify(w, null, 2) + '\n');
    console.log(`город ${w.city.name}, seed ${seed} → ${out}`);
    for (const s of w.shops) {
      const prices = s.listings.flatMap(l => l.variants.map(v => v.price.amount));
      console.log(`  ${s.shop.name.padEnd(36)} ${String(s.listings.length).padStart(3)} позиций, ${String(prices.length).padStart(3)} вариантов, ${rub(Math.min(...prices))} – ${rub(Math.max(...prices))}  [${s.schemas.join(', ')}]`);
    }
    for (const c of w.carriers) console.log(`  ${c.card.name.padEnd(44)} до ${c.card.max_weight_g / 1000} кг, сторона до ${c.card.max_side_mm} мм, ${c.card.storage.join('/')}, радиус ${c.card.zone.radius_m / 1000} км`);
    console.log(`  покупателей: ${w.buyers.length}`);
    break;
  }
  case 'world': {
    const w = await startSimWorld(generateWorld({ seed }), { dir: o.data ?? 'data/world', log: s => console.log('  ' + s) });
    console.log('\nМир поднят. Участники:');
    for (const p of w.participants) console.log(`  ${p.role.padEnd(10)} ${p.name.padEnd(44)} ${p.url}`);
    if (process.env.AOX_SIM_EXIT) { w.stop(); process.exit(0); }
    process.on('SIGINT', () => { w.stop(); process.exit(0); });
    process.on('SIGTERM', () => { w.stop(); process.exit(0); });
    break;
  }
  default: console.log(HELP); if (cmd) process.exit(2);
}
