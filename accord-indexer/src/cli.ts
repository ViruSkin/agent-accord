// Indexer command line (common to any schemas).
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { Indexer } from './indexer.ts';
import { startServer } from './server.ts';
import type { CredentialKind, Did, SchemaBody } from 'accord-core';

const HELP = `accord-indexer — Accord indexer

Usage: bun run cli <command> [options]    data: --data <folder> or ACCORD_DATA (default ./data)

  init --schema <file.json> [--schema …] --accreditor <did>=<url> [--accreditor …]
       [--require organization|person|none] [--claims organization,legal_name] [--chain <did of the network>=<validator did>,<validator did>… …]
       [--courts <did of a court>,<court did>…]  courts whose removal warrants to execute
       [--allow-local]  participants may have addresses inside a private network (by default — only while serving on 127.0.0.1)
                                create an indexer and publish its schemas
  info                          did, schemas, participants
  serve [--port 7300] [--host 127.0.0.1]
  publish-schema <file.json>    publish a new schema or a new version
  participants                  registered participants
  records <did> [--all]         a participant's active objects (--all — all accepted records)
`;

const { values: o, positionals: [cmd, arg] } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, schema: { type: 'string', multiple: true },
    accreditor: { type: 'string', multiple: true }, chain: { type: 'string', multiple: true }, require: { type: 'string' }, claims: { type: 'string' }, courts: { type: 'string' }, 'allow-local': { type: 'boolean' }, all: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  },
});
const dir = o.data ?? process.env.ACCORD_DATA ?? 'data';
const readSchema = (f: string) => JSON.parse(readFileSync(f, 'utf8')) as SchemaBody;

try {
  switch (cmd) {
    case 'init': {
      if (!o.schema?.length) throw new Error('at least one is required: --schema');
      const accreditors = Object.fromEntries((o.accreditor ?? []).map(a => { const i = a.indexOf('='); if (i < 0) throw new Error('--accreditor <did>=<url>'); return [a.slice(0, i), a.slice(i + 1)]; }));
      const req = o.require ?? 'organization';
      const require = req === 'none' ? null : req.includes(',') ? req.split(',') as CredentialKind[] : req as CredentialKind;
      const ix = await Indexer.init(dir, o.schema.map(readSchema), { accreditors, chains: (o.chain ?? []).map(c => ({ chain: c.slice(0, c.indexOf('=')) as Did, validators: c.slice(c.indexOf('=') + 1).split(',') as Did[] })), require_credential: require, required_claims: o.claims ? o.claims.split(',') : require === 'organization' ? ['organization'] : [], ...(o.courts ? { courts: o.courts.split(',') as Did[] } : {}), ...(o['allow-local'] ? { allow_local: true } : {}) });
      console.log(`indexer created ${ix.did}`);
      for (const s of await ix.schemas()) console.log(`schema ${s.body.name} v${s.body.version}: ${s.id}`);
      break;
    }
    case 'info': {
      const ix = await Indexer.open(dir);
      console.log(`did: ${ix.did}`);
      for (const s of await ix.schemas()) console.log(`schema ${s.body.name} v${s.body.version}: ${s.id}  [${Object.keys(s.body.record_types).join(', ')}]`);
      console.log(`participants: ${ix.participants().length}`);
      break;
    }
    case 'serve': { const ix = await Indexer.open(dir); const s = await startServer(ix, Number(o.port ?? 7300), o.host ?? '127.0.0.1'); console.log(`indexer ${ix.did} is listening on http://${s.hostname}:${s.port}`); break; }
    case 'publish-schema': { if (!arg) throw new Error('a schema file is required'); console.log(await (await Indexer.open(dir)).publishSchema(readSchema(arg))); break; }
    case 'participants': {
      for (const p of (await Indexer.open(dir)).participants())
        console.log(`${p.did}  ${p.url}  records up to seq ${p.head?.seq ?? '-'}  ${JSON.stringify(p.claims)}`);
      break;
    }
    case 'records': {
      if (!arg) throw new Error('required: did');
      const ix = await Indexer.open(dir);
      for (const c of o.all ? ix.copies(arg as Did) : ix.current(arg as Did)) console.log(`#${c.record.seq}  ${c.record.type}${c.key ? ' [' + c.key + ']' : ''}  ${JSON.stringify(c.record.body)}`);
      break;
    }
    default: console.log(HELP); if (cmd && !o.help) process.exit(2);
  }
} catch (e) {
  console.error('error:', (e as Error).message);
  process.exit(1);
}
