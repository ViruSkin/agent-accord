// Всё одной командой: хаб наблюдателя, мир Сингапура, режиссёр с ботами и экран.
//   bun run sim [--seed 42] [--speed 1] [--no-web] [--duration <сек>]
// Ctrl+C — остановить всё. Экран (vite) — отдельный процесс, его PID — в .pids/sim.pids.
import { parseArgs } from 'node:util';
import { appendFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { startHub } from '../../accord-observer/src/hub.ts';
import { generateWorld } from './spec.ts';
import { startSimWorld } from './world.ts';
import { Director } from './director.ts';

const { values: o } = parseArgs({ options: { seed: { type: 'string' }, speed: { type: 'string' }, 'no-web': { type: 'boolean' }, duration: { type: 'string' }, 'hub-port': { type: 'string' } } });
const ROOT = new URL('../../', import.meta.url).pathname;
const PIDS = join(ROOT, '.pids', 'sim.pids');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const record = join(ROOT, 'accord-sim', 'out', 'recordings', `${stamp}.jsonl`);
const log = (s: string) => console.log(`${new Date().toISOString().slice(11, 19)}  ${s}`);

// свой PID — в общий файл: остановить можно только по нему (kill <PID>), файл убирается при остановке
mkdirSync(join(ROOT, '.pids'), { recursive: true });
appendFileSync(PIDS, `${process.pid} bun src/run.ts ${process.argv.slice(2).join(' ')} (accord-sim) ${new Date().toISOString()}\n`);
const hub = startHub({ port: Number(o['hub-port'] ?? 7950), record });
log(`хаб наблюдателя: ${hub.url} (запись: ${record})`);
log('поднимаю мир Сингапура…');
const world = await startSimWorld(generateWorld({ seed: Number(o.seed ?? 42) }), {
  dir: join(ROOT, 'accord-sim', 'data', 'sim'), observer: hub.tapUrl,
  // ускоренные сроки: подтвердить получение — минута, передать в доставку — пять минут
  policy: { confirm_ms: 60_000, handover_ms: 300_000 },
});
log(`мир: ${world.shops.length} магазинов, ${world.carriers.length} доставки, ${world.buyers.length} покупателей`);

let web: ReturnType<typeof Bun.spawn> | null = null;
const WEB = join(ROOT, 'accord-observer', 'web');
if (!o['no-web']) {
  if (!existsSync(join(WEB, 'node_modules'))) log(`экран: сначала установите зависимости — cd ${WEB} && bun install`);
  else {
    web = Bun.spawn(['bun', '--bun', 'run', 'dev'], { cwd: WEB, stdout: 'ignore', stderr: 'ignore' });
    appendFileSync(PIDS, `${web.pid} bun --bun run dev (accord-observer/web) ${new Date().toISOString()}\n`);
    log('экран: http://localhost:3000  ← откройте в браузере');
  }
}

const director = new Director(world, { speed: Number(o.speed ?? 1), log });
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  log('останавливаю…');
  director.stop(); world.stop(); hub.stop();
  if (web) { web.kill(); await web.exited; }
  rmSync(PIDS, { force: true });
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
// длительность — один отложенный вызов остановки (для проверок), не опрос
if (o.duration) setTimeout(() => void stop(), Number(o.duration) * 1000);

log('покупатели начинают делать покупки (Ctrl+C — остановить)');
void director.run({ revokeArbiterAfter: 25 });
