// Командная строка хаба наблюдателя.
import { parseArgs } from 'node:util';
import { startHub } from './hub.ts';

const { values: o, positionals: [cmd] } = parseArgs({ allowPositionals: true, options: {
  port: { type: 'string' }, host: { type: 'string' }, record: { type: 'string' }, 'watch-dir': { type: 'string' }, replay: { type: 'string' }, speed: { type: 'string' } } });
if (cmd !== 'hub') { console.log('accord-observer hub [--port 7950] [--record recordings/<имя>.jsonl] [--watch-dir <папка ACCORD_TAP_DIR>] [--replay <файл> --speed 4]'); process.exit(cmd ? 2 : 0); }
const hub = startHub({ port: Number(o.port ?? 7950), hostname: o.host ?? '127.0.0.1', ...(o.record ? { record: o.record } : {}), ...(o['watch-dir'] ? { watchDir: o['watch-dir'] } : {}) });
console.log(`хаб наблюдателя: ${hub.url}\n  источники: ${hub.tapUrl}${o['watch-dir'] ? ` и папка ${o['watch-dir']}` : ''}\n  экраны: ${hub.liveUrl}`);
if (o.replay) { console.log(`проигрываю ${o.replay} ×${o.speed ?? 1}`); await hub.replay(o.replay, Number(o.speed ?? 1)); console.log('запись проиграна'); }
