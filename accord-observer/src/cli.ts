// Observer hub command line.
import { parseArgs } from 'node:util';
import { startHub } from './hub.ts';

const { values: o, positionals: [cmd] } = parseArgs({ allowPositionals: true, options: {
  port: { type: 'string' }, record: { type: 'string' }, 'watch-dir': { type: 'string' }, replay: { type: 'string' }, speed: { type: 'string' } } });
if (cmd !== 'hub') { console.log('accord-observer hub [--port 7950] [--record recordings/<name>.jsonl] [--watch-dir <ACCORD_TAP_DIR directory>] [--replay <file> --speed 4]'); console.log('ACCORD_HUB_TOKEN — the token for screens (default: a new random one)'); process.exit(cmd ? 2 : 0); }
const hub = startHub({ port: Number(o.port ?? 7950), ...(process.env.ACCORD_HUB_TOKEN ? { token: process.env.ACCORD_HUB_TOKEN } : {}), ...(o.record ? { record: o.record } : {}), ...(o['watch-dir'] ? { watchDir: o['watch-dir'] } : {}) });
console.log(`observer hub: ${hub.url}\n  sources: ${hub.tapUrl}${o['watch-dir'] ? ` and directory ${o['watch-dir']}` : ''}\n  screens: ${hub.liveUrl}\n  screen in a browser: http://localhost:3000/#hub=${encodeURIComponent(hub.liveUrl)}`);
if (o.replay) { console.log(`replaying ${o.replay} ×${o.speed ?? 1}`); await hub.replay(o.replay, Number(o.speed ?? 1)); console.log('recording replayed'); }
