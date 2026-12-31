// Everything in one command: the observer hub, the Phuket world, the director with its bots and the screen.
//   bun run sim [--seed 42] [--speed 1] [--no-web] [--duration <sec>] [--calm 12] [--public-port 7960 [--public-host <address>] [--visit-port 7951]]
// --public-port — the world is shown to anybody, reading only (a service on a server, see deploy/): no recording, the built screen instead of vite.
// --visit-port — anybody may also get an agent of their own for half an hour and buy something (visitors.ts); the port is of this machine, the public view leads to it.
// Ctrl+C stops everything. The screen (vite) is a separate process, its PID is in .pids/sim.pids.
import { parseArgs } from 'node:util';
import { appendFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { heapStats } from 'bun:jsc';
import { generateWorld } from './spec.ts';
import { startSimWorld } from './world.ts';
import { Director } from './director.ts';
import { startVisitors } from './visitors.ts';

const { values: o } = parseArgs({ options: { seed: { type: 'string' }, speed: { type: 'string' }, 'no-web': { type: 'boolean' }, duration: { type: 'string' }, 'hub-port': { type: 'string' }, calm: { type: 'string' }, 'public-port': { type: 'string' }, 'public-host': { type: 'string' }, 'visit-port': { type: 'string' } } });
const ROOT = new URL('../../', import.meta.url).pathname;
const PIDS = join(ROOT, '.pids', 'sim.pids');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const record = join(ROOT, 'accord-sim', 'out', 'recordings', `${stamp}.jsonl`);
const log = (s: string) => console.log(`${new Date().toISOString().slice(11, 19)}  ${s}`);

// our PID goes to the shared file: the only way to stop us is by it (kill <PID>); the file is removed on shutdown
mkdirSync(join(ROOT, '.pids'), { recursive: true });
appendFileSync(PIDS, `${process.pid} bun src/run.ts ${process.argv.slice(2).join(' ')} (accord-sim) ${new Date().toISOString()}\n`);
// the hub is a separate process: the world is busy with proofs, and the screen must not wait for it
const HUB = join(ROOT, 'accord-observer'), port = Number(o['hub-port'] ?? 7950);
const token = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString('base64url');
const hub = Bun.spawn([process.execPath, 'src/cli.ts', 'hub', '--port', String(port), ...(o['public-port'] ? ['--public-port', o['public-port'], ...(o['public-host'] ? ['--public-host', o['public-host']] : []), '--max-events', '40000', ...(o['visit-port'] ? ['--visit', `http://127.0.0.1:${o['visit-port']}`] : [])] : ['--record', record])], { cwd: HUB, env: { ...process.env, ACCORD_HUB_TOKEN: token }, stdout: 'pipe', stderr: 'inherit' });
appendFileSync(PIDS, `${hub.pid} bun src/cli.ts hub (accord-observer) ${new Date().toISOString()}\n`);
// its first line comes when it is listening
const first = await hub.stdout.getReader().read();
if (first.done) { rmSync(PIDS, { force: true }); throw new Error(`the observer hub did not start: is port ${port} taken?`); }
log(`observer hub: http://127.0.0.1:${port}${o['public-port'] ? `, public view on port ${o['public-port']}` : ` (recording: ${record})`}`);
log('bringing up the Phuket world…');
const world = await startSimWorld(generateWorld({ seed: Number(o.seed ?? 42) }), {
  dir: join(ROOT, 'accord-sim', 'data', 'sim'), gradually: true, observer: `ws://127.0.0.1:${port}/tap`,
  // shortened deadlines: confirm receipt — a minute, hand over for delivery — five minutes
  policy: { confirm_ms: 60_000, handover_ms: 300_000 },
});
log(`world: ${world.shops.length} shops, ${world.carriers.length} carriers, ${world.buyers.length} buyers`);

let web: ReturnType<typeof Bun.spawn> | null = null;
const WEB = join(ROOT, 'accord-observer', 'web');
if (!o['no-web'] && !o['public-port']) {
  if (!existsSync(join(WEB, 'node_modules'))) log(`screen: install the dependencies first — cd ${WEB} && bun install`);
  else {
    web = Bun.spawn(['bun', '--bun', 'run', 'dev'], { cwd: WEB, stdout: 'ignore', stderr: 'ignore' });
    appendFileSync(PIDS, `${web.pid} bun --bun run dev (accord-observer/web) ${new Date().toISOString()}\n`);
    log(`screen: http://localhost:3000/#hub=${encodeURIComponent(`ws://127.0.0.1:${port}/live?token=${token}`)}  ← open in a browser`);
  }
}

const director = new Director(world, { speed: Number(o.speed ?? 1), calm: Number(o.calm ?? 1), log });
const visitors = o['public-port'] && o['visit-port'] ? startVisitors(world, director, { port: Number(o['visit-port']), log }) : null;
// kill -USR2 <PID>: what the memory is taken by, into the log
process.on('SIGUSR2', () => {
  Bun.gc(true);
  const h = heapStats(), m = process.memoryUsage(), mb = (n: number) => Math.round(n / 1e6);
  log(`memory, MB: rss ${mb(m.rss)}, heap ${mb(h.heapSize)}, of it outside the objects ${mb(h.extraMemorySize)}, buffers ${mb(m.arrayBuffers)}; ` +
    Object.entries(h.objectTypeCounts).sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k, n]) => `${k} ${n}`).join(', '));
});
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  log('stopping…');
  visitors?.stop(); director.stop(); world.stop(); hub.kill(); await hub.exited;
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
