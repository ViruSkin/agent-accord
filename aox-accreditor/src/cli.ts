// Командная строка оператора аккредитора.
import { parseArgs } from 'node:util';
import { Accreditor } from './accreditor.ts';
import { startServer } from './server.ts';
import type { CredentialKind, Did } from 'aox-core';

const HELP = `aox-accreditor — аккредитор AOX (концепт: один, в роли государства)

Использование: bun run cli <команда> [параметры]    данные: --data <папка> или AOX_DATA (по умолчанию ./data)

  init                              создать ключи и пустой журнал
  info                              did, число записей
  serve [--port 7100] [--host 127.0.0.1]   принимать сообщения (POST /aox/v0/messages)
  applications [--all]              заявки верификаторов (по умолчанию — ожидающие)
  approve <id> [--days 365] [--kinds person,organization]   одобрить: запись аккредитации в журнал
  reject <id> --reason <текст>      отклонить заявку
  revoke <did-верификатора> --reason <текст> [--since <RFC 3339>]   отозвать аккредитацию с даты
  log                               показать журнал
`;

const { values: o, positionals: [cmd, arg] } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, all: { type: 'boolean' },
    days: { type: 'string' }, kinds: { type: 'string' }, reason: { type: 'string' }, since: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  },
});
const dir = o.data ?? process.env.AOX_DATA ?? 'data';
const need = (v: string | undefined, what: string): string => { if (!v) { console.error(`нужно указать ${what}`); process.exit(2); } return v; };

try {
  switch (cmd) {
    case 'init': { const a = await Accreditor.init(dir); console.log(`создан аккредитор ${a.did}\nданные: ${dir}`); break; }
    case 'info': { const a = await Accreditor.open(dir); const h = await a.log.head(); console.log(`did: ${a.did}\nзаписей: ${h ? h.seq + 1 : 0}`); break; }
    case 'serve': {
      const a = await Accreditor.open(dir);
      const s = startServer(a, Number(o.port ?? 7100), o.host ?? '127.0.0.1');
      console.log(`аккредитор ${a.did} слушает http://${s.hostname}:${s.port}`);
      break;
    }
    case 'applications': {
      const list = (await Accreditor.open(dir)).applications(o.all);
      if (!list.length) console.log('заявок нет');
      for (const x of list) console.log(`${x.id}  ${x.status.padEnd(8)}  ${x.name}  [${x.kinds.join(',')}]  ${x.verifier}${x.contact ? '  ' + x.contact : ''}`);
      break;
    }
    case 'approve': {
      const a = await Accreditor.open(dir);
      const r = await a.approve(need(arg, 'id заявки'), {
        ...(o.days ? { days: Number(o.days) } : {}),
        ...(o.kinds ? { kinds: o.kinds.split(',') as CredentialKind[] } : {}),
      });
      console.log(`одобрено: ${r.verifier}\nзапись аккредитации: ${r.accreditation}`);
      break;
    }
    case 'reject': { const r = (await Accreditor.open(dir)).reject(need(arg, 'id заявки'), need(o.reason, '--reason')); console.log(`отклонено: ${r.id}`); break; }
    case 'revoke': {
      const ids = await (await Accreditor.open(dir)).revoke(need(arg, 'did верификатора') as Did, need(o.reason, '--reason'), o.since ? new Date(o.since) : undefined);
      console.log(`отозвано аккредитаций: ${ids.length}`);
      break;
    }
    case 'log': { for (const r of await (await Accreditor.open(dir)).log.list()) console.log(`#${r.seq}  ${r.created_at}  ${r.type}  ${JSON.stringify(r.body)}`); break; }
    default: console.log(HELP); if (cmd && !o.help) process.exit(2);
  }
} catch (e) {
  console.error('ошибка:', (e as Error).message);
  process.exit(1);
}
