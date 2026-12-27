// Командная строка оператора симулятора леджера.
import { parseArgs } from 'node:util';
import { Ledger } from './ledger.ts';
import { startServer } from './server.ts';
import type { Did, HashId } from 'accord-core';

const HELP = `accord-ledger — симулятор сети расчётов Accord (концепт: деньги ненастоящие)

Использование: bun run cli <команда> [параметры]    данные: --data <папка> или ACCORD_DATA (по умолчанию ./data)

  init                                  создать ключи леджера
  info                                  did, число счетов и эскроу
  serve [--port 7600] [--host 127.0.0.1]   сроки срабатывают разовым триггером в момент срока
  mint <did> <сумма> [--currency RUB]   выпустить средства на счёт (в минимальных единицах)
  balance <did>                         балансы счёта
  escrows                               все эскроу
  show <id>                             эскроу подробно
`;

const { values: o, positionals: [cmd, a1, a2] } = parseArgs({ allowPositionals: true, options: {
  data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, currency: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
const dir = o.data ?? process.env.ACCORD_DATA ?? 'data';

try {
  switch (cmd) {
    case 'init': console.log(`создан леджер ${(await Ledger.init(dir)).did}`); break;
    case 'info': { const l = await Ledger.open(dir); console.log(`did: ${l.did}\nсчетов: ${Object.keys(l.balances()).length}\nэскроу: ${l.escrows().length}`); break; }
    case 'serve': { const l = await Ledger.open(dir); const s = startServer(l, Number(o.port ?? 7600), o.host ?? '127.0.0.1'); console.log(`леджер ${l.did} слушает http://${s.hostname}:${s.port}`); break; }
    case 'mint': { if (!a1 || !a2) throw new Error('mint <did> <сумма>'); const l = await Ledger.open(dir); l.mint(a1 as Did, Number(a2), o.currency ?? 'RUB'); console.log(`баланс: ${l.balance(a1 as Did, o.currency ?? 'RUB')}`); break; }
    case 'balance': { if (!a1) throw new Error('balance <did>'); console.log(JSON.stringify((await Ledger.open(dir)).balances()[a1] ?? {})); break; }
    case 'escrows': for (const e of (await Ledger.open(dir)).escrows()) console.log(`${e.id}  ${e.state.padEnd(8)}  ${e.locked} ${e.plan.currency}  фактов: ${e.facts.length}`); break;
    case 'show': { if (!a1) throw new Error('show <id>'); const l = await Ledger.open(dir); const e = l.escrow(a1 as HashId); if (!e) throw new Error('нет такого'); console.log(JSON.stringify(l.view(e), null, 2)); break; }
    default: console.log(HELP); if (cmd && !o.help) process.exit(2);
  }
} catch (e) { console.error('ошибка:', (e as Error).message); process.exit(1); }
