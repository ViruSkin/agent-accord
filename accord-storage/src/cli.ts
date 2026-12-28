// Storage command line:
//   bun src/cli.ts init  --data <folder> --owners did1,did2|any [--term-days 30] [--quota-mb 1024] [--total-mb 16384] [--courts did1,did2] [--allow-local]
//             any — whoever asks, within --total-mb; --allow-local — authors' nodes may have addresses in a private network
//   bun src/cli.ts serve --data <folder> --port 7800 [--host 127.0.0.1]
import { parseArgs } from 'node:util';
import type { Did } from 'accord-core';
import { Storage } from './storage.ts';

const { values: o, positionals: [cmd] } = parseArgs({ allowPositionals: true, options: { data: { type: 'string' }, owners: { type: 'string' }, 'term-days': { type: 'string' }, 'quota-mb': { type: 'string' }, 'total-mb': { type: 'string' }, 'allow-local': { type: 'boolean' }, courts: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' } } });
const dir = o.data ?? 'data/storage';
switch (cmd) {
  case 'init': {
    if (!o.owners) { console.error('required: --owners did1,did2 (or any)'); process.exit(2); }
    const s = Storage.init(dir, { owners: o.owners === 'any' ? 'any' : o.owners.split(',') as Did[], ...(o['term-days'] ? { term_ms: Number(o['term-days']) * 86_400_000 } : {}), ...(o['quota-mb'] ? { quota_bytes: Number(o['quota-mb']) * 2 ** 20 } : {}), ...(o['total-mb'] ? { total_bytes: Number(o['total-mb']) * 2 ** 20 } : {}), ...(o['allow-local'] ? { allow_local: true } : {}), ...(o.courts ? { courts: o.courts.split(',') as Did[] } : {}) });
    console.log(`storage ${s.did}`); break;
  }
  case 'serve': {
    const s = Storage.open(dir);
    const srv = s.serve({ port: Number(o.port ?? 7800), ...(o.host ? { hostname: o.host } : {}) });
    await s.resume();
    console.log(`storage ${s.did} is listening on http://${srv.hostname}:${srv.port}`);
    break;
  }
  default: console.log('commands: init | serve'); if (cmd) process.exit(2);
}
