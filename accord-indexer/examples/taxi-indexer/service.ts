// Служба индексатора такси: bun examples/taxi-indexer/service.ts --data data/taxi --port 7310 --accreditor <did>=<url> [--chain <did сети>=<did валидатора>,…]
import { parseArgs } from 'node:util';
import { serveParticipant, type Did } from 'accord-core';
import { TaxiIndexer, type TaxiIndexerConfig } from './taxi-indexer.ts';

export function serveTaxiIndexer(t: TaxiIndexer, port: number, hostname = '127.0.0.1') {
  return serveParticipant({ keys: t.keys, handlers: t.handlers(), streams: t.streams(), port, hostname, info: { role: 'indexer', name: t.config.name ?? 'Индексатор такси' } });
}

if (import.meta.main) {
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, accreditor: { type: 'string', multiple: true }, chain: { type: 'string', multiple: true }, name: { type: 'string' } } });
  const pair = (s: string) => [s.slice(0, s.indexOf('=')), s.slice(s.indexOf('=') + 1)] as const;
  const cfg: TaxiIndexerConfig = {
    accreditors: Object.fromEntries((o.accreditor ?? []).map(pair)) as Record<Did, string>,
    chains: (o.chain ?? []).map(c => ({ chain: pair(c)[0] as Did, validators: pair(c)[1].split(',') as Did[] })),
    ...(o.name ? { name: o.name } : {}),
  };
  const dir = o.data ?? 'data/taxi';
  const { existsSync } = await import('node:fs');
  const t = existsSync(`${dir}/keys.json`) ? await TaxiIndexer.open(dir, cfg) : await TaxiIndexer.init(dir, cfg);
  serveTaxiIndexer(t, Number(o.port ?? 7310), o.host ?? '127.0.0.1');
  console.log(`индексатор такси ${t.did} слушает http://${o.host ?? '127.0.0.1'}:${o.port ?? 7310}`);
}
