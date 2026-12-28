// Everything in one command: the observer hub, the Phuket world, the director with its bots and the screen.
//   bun run sim [--seed 42] [--speed 1] [--no-web] [--duration <sec>]
// Ctrl+C stops everything. The screen (vite) is a separate process, its PID is in .pids/sim.pids.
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

// our PID goes to the shared file: the only way to stop us is by it (kill <PID>); the file is removed on shutdown
mkdirSync(join(ROOT, '.pids'), { recursive: true });
appendFileSync(PIDS, `${process.pid} bun src/run.ts ${process.argv.slice(2).join(' ')} (accord-sim) ${new Date().toISOString()}\n`);
const hub = startHub({ port: Number(o['hub-port'] ?? 7950), record });
log(`observer hub: ${hub.url} (recording: ${record})`);
log('bringing up the Phuket world…');
const world = await startSimWorld(generateWorld({ seed: Number(o.seed ?? 42) }), {
  dir: join(ROOT, 'accord-sim', 'data', 'sim'), observer: hub.tapUrl,
  // shortened deadlines: confirm receipt — a minute, hand over for delivery — five minutes
  policy: { confirm_ms: 60_000, handover_ms: 300_000 },
});
log(`world: ${world.shops.length} shops, ${world.carriers.length} carriers, ${world.buyers.length} buyers`);

let web: ReturnType<typeof Bun.spawn> | null = null;
const WEB = join(ROOT, 'accord-observer', 'web');
if (!o['no-web']) {
  if (!existsSync(join(WEB, 'node_modules'))) log(`screen: install the dependencies first — cd ${WEB} && bun install`);
  else {
    web = Bun.spawn(['bun', '--bun', 'run', 'dev'], { cwd: WEB, stdout: 'ignore', stderr: 'ignore' });
    appendFileSync(PIDS, `${web.pid} bun --bun run dev (accord-observer/web) ${new Date().toISOString()}\n`);
    log('screen: http://localhost:3000  ← open in a browser');
  }
}

const director = new Director(world, { speed: Number(o.speed ?? 1), log });
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  log('stopping…');
  director.stop(); world.stop(); hub.stop();
  if (web) { web.kill(); await web.exited; }
  rmSync(PIDS, { force: true });
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
// duration — a single delayed call to stop (for checks), not polling
if (o.duration) setTimeout(() => void stop(), Number(o.duration) * 1000);

log('buyers start shopping (Ctrl+C to stop)');
void director.run({ revokeArbiterAfter: 25 });
