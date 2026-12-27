// Командная строка страховщика.
import { parseArgs } from 'node:util';
import type { Did } from 'accord-core';
import { Insurer } from './insurer.ts';
import { startServer } from './server.ts';

const HELP = `accord-insurer — страховщик Accord

Использование: bun run cli <команда> [параметры]    данные: --data <папка> или ACCORD_DATA (по умолчанию ./data)

  init [--public-url http://127.0.0.1:7900] [--name <название>] --percent 1 [--min 1000] [--max 100000] [--currency RUB] --max-coverage <сумма> --arbiter <did> [--arbiter <did> …]
                                  тариф: процент от покрытия, не меньше min и не больше max (минимальные единицы);
                                  арбитры, по чьему решению выплачиваем возмещение (spec 06 §Страховщик)
  serve [--port 7900] [--host 127.0.0.1]   котировки, согласие быть страховщиком, депозит покрытия
  deals                           сделки, где мы страховщик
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
      console.log(`создан страховщик ${i.did}`);
      break;
    }
    case 'serve': {
      const i = await Insurer.open(dir);
      const c = i.node.config().chain;
      if (c) await i.node.connectChain(c);
      const s = startServer(i, Number(o.port ?? 7900), o.host ?? '127.0.0.1', { log: m => console.log(`${new Date().toISOString()}  ${m}`) });
      console.log(`страховщик ${i.did} слушает http://${s.hostname}:${s.port}`);
      break;
    }
    case 'deals': for (const d of (await Insurer.open(dir)).node.deals().deals()) console.log(`${d.id}  ${d.status}`); break;
    default: console.log(HELP); if (cmd) process.exit(2);
  }
} catch (e) { console.error('ошибка:', (e as Error).message); process.exit(1); }
