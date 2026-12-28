// Insurer command line.
import { parseArgs } from 'node:util';
import type { Did } from 'accord-core';
import { Insurer } from './insurer.ts';
import { startServer } from './server.ts';

const HELP = `accord-insurer — Accord insurer

Usage: bun run cli <command> [options]    data: --data <folder> or ACCORD_DATA (default ./data)

  init [--public-url http://127.0.0.1:7900] [--name <name>] --percent 1 [--min 1000] [--max 100000] [--currency RUB] --max-coverage <amount> --arbiter <did> [--arbiter <did> …]
                                  tariff: a percentage of the coverage, at least min and at most max (minor units);
                                  arbiters by whose ruling we pay the indemnity (spec 06 §Insurer)
  serve [--port 7900] [--host 127.0.0.1]   quotes, agreeing to be the insurer, depositing the coverage
  deals                           deals where we are the insurer
`;
const { values: o, positionals: [cmd] } = parseArgs({ allowPositionals: true, options: {
  data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, 'public-url': { type: 'string' }, name: { type: 'string' },
  percent: { type: 'string' }, min: { type: 'string' }, max: { type: 'string' }, currency: { type: 'string' }, 'max-coverage': { type: 'string' }, arbiter: { type: 'string', multiple: true } } });
const dir = o.data ?? process.env.ACCORD_DATA ?? 'data';
try {
  switch (cmd) {
    case 'init': {
      const i = await Insurer.init(dir, { public_url: o['public-url'] ?? null, ...(o.name ? { name: o.name } : {}),
        tariff: { bp: Math.round(Number(o.percent ?? 0) * 100), min: Number(o.min ?? 0), max: Number(o.max ?? 0), currency: o.currency ?? 'RUB' }, max_coverage: Number(o['max-coverage'] ?? 0), arbiters: (o.arbiter ?? []) as Did[] });
      console.log(`insurer created: ${i.did}`);
      break;
    }
    case 'serve': {
      const i = await Insurer.open(dir);
      const c = i.node.config().chain;
      if (c) await i.node.connectChain(c);
      const s = startServer(i, Number(o.port ?? 7900), o.host ?? '127.0.0.1', { log: m => console.log(`${new Date().toISOString()}  ${m}`) });
      console.log(`insurer ${i.did} is listening on http://${s.hostname}:${s.port}`);
      break;
    }
    case 'deals': for (const d of (await Insurer.open(dir)).node.deals().deals()) console.log(`${d.id}  ${d.status}`); break;
    default: console.log(HELP); if (cmd) process.exit(2);
  }
} catch (e) { console.error('error:', (e as Error).message); process.exit(1); }
