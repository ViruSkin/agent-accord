// Observer hub command line.
import { parseArgs } from 'node:util';
import { startHub } from './hub.ts';

const { values: o, positionals: [cmd] } = parseArgs({ allowPositionals: true, options: {
  port: { type: 'string' }, host: { type: 'string' }, record: { type: 'string' }, 'watch-dir': { type: 'string' }, replay: { type: 'string' }, speed: { type: 'string' } } });
if (cmd !== 'hub') { console.log('accord-observer hub [--port 7950] [--record recordings/<name>.jsonl] [--watch-dir <ACCORD_TAP_DIR directory>] [--replay <file> --speed 4]'); process.exit(cmd ? 2 : 0); }
const hub = startHub({ port: Number(o.port ?? 7950), hostname: o.host ?? '127.0.0.1', ...(o.record ? { record: o.record } : {}), ...(o['watch-dir'] ? { watchDir: o['watch-dir'] } : {}) });
console.log(`observer hub: ${hub.url}\n  sources: ${hub.tapUrl}${o['watch-dir'] ? ` and directory ${o['watch-dir']}` : ''}\n  screens: ${hub.liveUrl}`);
if (o.replay) { console.log(`replaying ${o.replay} ×${o.speed ?? 1}`); await hub.replay(o.replay, Number(o.speed ?? 1)); console.log('recording replayed'); }
