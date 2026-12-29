#!/usr/bin/env bun
// Auditor: init — keys and journal; serve — accept requests under warrants. spec 11, ADR 0023
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Auditor } from './auditor.ts';
import { startServer } from '../../accord-node/src/index.ts';
import { reconnectPause, type Did, type Document } from 'accord-core';

const HELP = `accord-auditor — auditor (court, tax authority, central bank)
  init --name <name> [--court <did> …]    the auditor's keys and journal; whose warrants to trust
  serve --chain-url <url> [--port 7900]   disclose shares under warrants; copies of transactions come from this network node
  courts --court <did> …                  replace the list of courts
  annul --document <file> --case <number> --chain-url <url>   for a court: annul a document of our jurisdiction
  keys rotate [--next <file>] [--after <file>] [--leaked]   rotate the keys (same did): the rotation is recorded in the journal;
                                          restart serve afterwards: it tells the network`;
const { values: o, positionals: [cmd, sub] } = parseArgs({ allowPositionals: true, options: { data: { type: 'string' }, document: { type: 'string' }, case: { type: 'string' }, next: { type: 'string' }, after: { type: 'string' }, leaked: { type: 'boolean' },  name: { type: 'string' }, court: { type: 'string', multiple: true }, 'chain-url': { type: 'string' }, port: { type: 'string' } } });
const dir = o.data ?? 'data';
switch (cmd) {
  case 'init': console.log(`auditor: ${(await Auditor.init(dir, { name: o.name ?? 'Auditor', courts: (o.court ?? []) as Did[] })).did}`); break;
  case 'keys': {
    if (sub !== 'rotate') throw new Error('keys rotate [--next <file>] [--after <file>] [--leaked]  (--leaked: the current secret may be stolen)');
    const n = (await Auditor.open(dir)).node;
    const r = await n.rotateKeys({ ...(o.next ? { nextPath: o.next } : {}), ...(o.after ? { afterPath: o.after } : {}), ...(o.leaked ? { leaked: true } : {}) });
    console.log(`keys rotated: set ${r.rotation.n}, same did (${n.did}). Move the new next-key secret off this machine.`);
    break;
  }
  case 'courts': (await Auditor.open(dir)).setCourts((o.court ?? []) as Did[]); console.log('saved'); break;
  case 'annul': {
    if (!o['chain-url'] || !o.document || !o.case) throw new Error('--document <file> --case <number> --chain-url <url>');
    const raw = JSON.parse(readFileSync(o.document, 'utf8')) as { document?: unknown };
    console.log(`annulled, record ${await (await Auditor.open(dir, { chainUrl: o['chain-url'] })).annul((raw.document ?? raw) as Document, o.case)}`);
    process.exit(0);
  }
  case 'serve': {
    if (!o['chain-url']) throw new Error('--chain-url');
    const a = await Auditor.open(dir, { chainUrl: o['chain-url'] });
    const s = startServer(a.node, Number(o.port ?? 7900), '127.0.0.1', { extra: a.handlers() });
    console.log(`auditor ${a.did} on :${s.port}`);
    // the server is already up: after the network's news wallets come here for new tag keys
    for (let attempt = 1; ; attempt++) {
      try { await a.announceKeys(); break; } catch (e) { console.error(`the network does not know about our key rotation yet: ${(e as Error).message}`); await Bun.sleep(reconnectPause(attempt)); }
    }
    break;
  }
  default: console.log(HELP);
}
