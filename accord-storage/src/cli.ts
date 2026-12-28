// Storage command line:
//   bun src/cli.ts init  --data <folder> [--owners did1,did2] [--term-days 30] [--quota-mb 1024] [--courts did1,did2]
//   bun src/cli.ts serve --data <folder> --port 7800 [--host 127.0.0.1]
import { parseArgs } from 'node:util';
import type { Did } from 'accord-core';
import { Storage } from './storage.ts';

const { values: o, positionals: [cmd] } = parseArgs({ allowPositionals: true, options: { data: { type: 'string' }, owners: { type: 'string' }, 'term-days': { type: 'string' }, 'quota-mb': { type: 'string' }, courts: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' } } });
const dir = o.data ?? 'data/storage';
switch (cmd) {
  case 'init': {
    const s = Storage.init(dir, { ...(o.owners ? { owners: o.owners.split(',') as Did[] } : {}), ...(o['term-days'] ? { term_ms: Number(o['term-days']) * 86_400_000 } : {}), ...(o['quota-mb'] ? { quota_bytes: Number(o['quota-mb']) << 20 } : {}), ...(o.courts ? { courts: o.courts.split(',') as Did[] } : {}) });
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
