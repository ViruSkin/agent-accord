// Командная строка арбитра.
import { parseArgs } from 'node:util';
import { Arbiter } from './arbiter.ts';
import { startServer } from './server.ts';
import type { HashId } from 'aox-core';

const HELP = `aox-arbiter — арбитр AOX

Использование: bun run cli <команда> [параметры]    данные: --data <папка> или AOX_DATA (по умолчанию ./data)

  init [--public-url http://127.0.0.1:7800] [--name <название>] [--percent 2 --min 10000 --max 200000 --currency RUB]
                                           тариф: процент от суммы сделки, не меньше min и не больше max
                                           (в минимальных единицах); платит проигравший
  serve [--port 7800] [--host 127.0.0.1]   согласие быть арбитром, приём заявлений и доказательств
  cases                                    дела
  show <id-сделки>                         дело и сделка целиком: условия, факты, заявления, доказательства
  rule <id-сделки> --pay seller=<сумма>,carrier=<сумма> [--forfeit buyer|seller] --reason <текст>
                                           вынести решение: суммы в минимальных единицах (не указанным — 0);
                                           --forfeit — чей залог удержать (проигравший платит арбитру);
                                           остальное вернётся. Леджер выплатит сразу.
`;
const { values: o, positionals: [cmd, arg] } = parseArgs({ allowPositionals: true, options: {
  data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, 'public-url': { type: 'string' }, name: { type: 'string' },
  pay: { type: 'string' }, reason: { type: 'string' }, forfeit: { type: 'string' }, percent: { type: 'string' }, min: { type: 'string' }, max: { type: 'string' }, currency: { type: 'string' } } });
const dir = o.data ?? process.env.AOX_DATA ?? 'data';
try {
  switch (cmd) {
    case 'init': console.log(`создан арбитр ${(await Arbiter.init(dir, { public_url: o['public-url'] ?? null, ...(o.name ? { name: o.name } : {}), ...(o.percent ? { tariff: { bp: Math.round(Number(o.percent) * 100), min: Number(o.min ?? 0), max: Number(o.max ?? 0), currency: o.currency ?? 'RUB' } } : {}) })).did}`); break;
    case 'serve': {
      const a = await Arbiter.open(dir);
      const s = startServer(a, Number(o.port ?? 7800), o.host ?? '127.0.0.1');
      a.onCase(c => console.log(`${new Date().toISOString()}  дело ${c.agreement}: ${c.status}${c.statement ? ' — ' + c.statement : ''}`));
      console.log(`арбитр ${a.did} слушает http://${s.hostname}:${s.port}`);
      break;
    }
    case 'cases': for (const c of (await Arbiter.open(dir)).cases()) console.log(`${c.agreement}  ${c.status}  ${c.statement ?? '(заявления нет)'}  доказательств: ${c.evidence.length}`); break;
    case 'show': {
      if (!arg) throw new Error('show <id-сделки>');
      const a = await Arbiter.open(dir);
      console.log(JSON.stringify({ case: a.case(arg as HashId), agreement: a.node.deals().deal(arg as HashId)?.agreement.offer }, null, 2));
      break;
    }
    case 'rule': {
      if (!arg || !o.pay || !o.reason) throw new Error('rule <id> --pay seller=…,carrier=… --reason …');
      const amounts = Object.fromEntries(o.pay.split(',').map(kv => { const [k, v] = kv.split('='); return [k!, Number(v)]; }));
      const v = await (await Arbiter.open(dir)).rule(arg as HashId, { amounts, reason: o.reason, ...(o.forfeit ? { forfeit: o.forfeit.split(',') } : {}) });
      console.log(`решение вынесено; оплата: ${v.state}; выплаты: ${v.payouts.map(p => p.role + '=' + (p.paid ?? '—')).join(', ')}; возврат: ${v.refunded}`);
      process.exit(0);
    }
    default: console.log(HELP); if (cmd) process.exit(2);
  }
} catch (e) { console.error('ошибка:', (e as Error).message); process.exit(1); }
