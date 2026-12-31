// Observer hub command line.
import { parseArgs } from 'node:util';
import { startHub } from './hub.ts';

const { values: o, positionals: [cmd] } = parseArgs({ allowPositionals: true, options: {
  port: { type: 'string' }, record: { type: 'string' }, 'watch-dir': { type: 'string' }, replay: { type: 'string' }, speed: { type: 'string' }, 'public-port': { type: 'string' }, 'public-host': { type: 'string' }, 'max-events': { type: 'string' }, visit: { type: 'string' } } });
if (cmd !== 'hub') { console.log('accord-observer hub [--port 7950] [--record recordings/<name>.jsonl] [--watch-dir <ACCORD_TAP_DIR directory>] [--replay <file> --speed 4] [--public-port 7960 --public-host 127.0.0.1 [--visit <address of the service for visitors>]] [--max-events 200000]'); console.log('--public-port — also show everything to anybody, reading only, with the built screen (web: bun run build); for an invented world'); console.log('ACCORD_HUB_TOKEN — the token for screens (default: a new random one)'); process.exit(cmd ? 2 : 0); }
const hub = startHub({ port: Number(o.port ?? 7950), ...(process.env.ACCORD_HUB_TOKEN ? { token: process.env.ACCORD_HUB_TOKEN } : {}), ...(o.record ? { record: o.record } : {}), ...(o['watch-dir'] ? { watchDir: o['watch-dir'] } : {}), ...(o['max-events'] ? { maxEvents: Number(o['max-events']) } : {}),
  ...(o['public-port'] ? { public: { port: Number(o['public-port']), ...(o['public-host'] ? { hostname: o['public-host'] } : {}), web: new URL('../web/dist/client', import.meta.url).pathname, ...(o.visit ? { visit: o.visit } : {}) } } : {}) });
if (hub.publicUrl) console.log(`public view: ${hub.publicUrl}`);
console.log(`observer hub: ${hub.url}\n  sources: ${hub.tapUrl}${o['watch-dir'] ? ` and directory ${o['watch-dir']}` : ''}\n  screens: ${hub.liveUrl}\n  screen in a browser: http://localhost:3000/#hub=${encodeURIComponent(hub.liveUrl)}`);
if (o.replay) { console.log(`replaying ${o.replay} ×${o.speed ?? 1}`); await hub.replay(o.replay, Number(o.speed ?? 1)); console.log('recording replayed'); }
