#!/usr/bin/env bun
// Орган аудита: init — ключи и журнал; serve — принимать запросы по ордерам. spec 11, ADR 0023
import { parseArgs } from 'node:util';
import { Auditor } from './auditor.ts';
import { startServer } from '../../aox-node/src/index.ts';
import type { Did } from 'aox-core';

const HELP = `aox-auditor — орган аудита (суд, налоговая, центральный банк)
  init --name <имя> [--court <did> …]     ключи и журнал органа; чьим ордерам доверять
  serve --chain-url <url> [--port 7900]   раскрывать доли по ордерам; копии операций — у этого узла сети
  courts --court <did> …                  сменить список судов`;
const { values: o, positionals: [cmd] } = parseArgs({ allowPositionals: true, options: { data: { type: 'string' }, name: { type: 'string' }, court: { type: 'string', multiple: true }, 'chain-url': { type: 'string' }, port: { type: 'string' } } });
const dir = o.data ?? 'data';
switch (cmd) {
  case 'init': console.log(`орган аудита: ${(await Auditor.init(dir, { name: o.name ?? 'Орган аудита', courts: (o.court ?? []) as Did[] })).did}`); break;
  case 'courts': (await Auditor.open(dir)).setCourts((o.court ?? []) as Did[]); console.log('сохранено'); break;
  case 'serve': {
    if (!o['chain-url']) throw new Error('--chain-url');
    const a = await Auditor.open(dir, { chainUrl: o['chain-url'] });
    const s = startServer(a.node, Number(o.port ?? 7900), '127.0.0.1', { extra: a.handlers() });
    console.log(`орган аудита ${a.did} на :${s.port}`);
    break;
  }
  default: console.log(HELP);
}
