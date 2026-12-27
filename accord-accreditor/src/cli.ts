// Командная строка оператора аккредитора.
import { parseArgs } from 'node:util';
import { Accreditor } from './accreditor.ts';
import { startServer } from './server.ts';
import { rotateParticipantKeys, type CredentialKind, type Did } from 'accord-core';

const HELP = `accord-accreditor — аккредитор Accord (концепт: один, в роли государства)

Использование: bun run cli <команда> [параметры]    данные: --data <папка> или ACCORD_DATA (по умолчанию ./data)

  init                              создать ключи и пустой журнал
  info                              did, число записей
  serve [--port 7100] [--host 127.0.0.1]   принимать сообщения (POST /accord/v0/messages)
  applications [--all]              заявки верификаторов (по умолчанию — ожидающие)
  approve <id> [--days 365] [--kinds person,organization]   одобрить: запись аккредитации в журнал
  reject <id> --reason <текст>      отклонить заявку
  revoke <did> --reason <текст> [--since <RFC 3339>] [--slash]   отозвать аккредитацию (верификатора или арбитра) с даты;
                                    --slash — изъять депозит арбитра
  arbiters --chain <did сети>=<url узла> --chain-id <имя> --min-stake <сумма> [--currency THB]   принимать заявки арбитров с депозитом в сети Accord
  log                               показать журнал
  keys rotate [--next <файл>] [--after <файл>]   сменить ключи (did тот же): запись о смене — в журнал
`;

const { values: o, positionals: [cmd, arg] } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, all: { type: 'boolean' }, next: { type: 'string' }, after: { type: 'string' }, 
    days: { type: 'string' }, slash: { type: 'boolean' }, chain: { type: 'string' }, 'chain-id': { type: 'string' }, 'min-stake': { type: 'string' }, currency: { type: 'string' }, kinds: { type: 'string' }, reason: { type: 'string' }, since: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  },
});
const dir = o.data ?? process.env.ACCORD_DATA ?? 'data';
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
      for (const x of list) console.log(`${x.id}  ${x.status.padEnd(8)}  ${(x.role ?? 'verifier').padEnd(8)}  ${x.name}  [${x.kinds.join(',')}]  ${x.verifier}${x.contact ? '  ' + x.contact : ''}`);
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
    case 'reject': { const r = await (await Accreditor.open(dir)).reject(need(arg, 'id заявки'), need(o.reason, '--reason')); console.log(`отклонено: ${r.id}`); break; }
    case 'revoke': {
      const ids = await (await Accreditor.open(dir)).revoke(need(arg, 'did') as Did, need(o.reason, '--reason'), o.since ? new Date(o.since) : undefined, { slash: !!o.slash });
      console.log(`отозвано аккредитаций: ${ids.length}`);
      break;
    }
    case 'arbiters': {
      const l = need(o.chain, '--chain <did сети>=<url узла>');
      (await Accreditor.open(dir)).setConfig({ chain: { did: l.slice(0, l.indexOf('=')) as Did, url: l.slice(l.indexOf('=') + 1), chain: need(o['chain-id'], '--chain-id') }, arbiter_min_stake: { amount: Number(need(o['min-stake'], '--min-stake')), currency: o.currency ?? 'THB' } });
      console.log('сохранено');
      break;
    }
    case 'keys': {
      if (arg !== 'rotate') throw new Error('keys rotate [--next <файл>] [--after <файл>]');
      const a = await Accreditor.open(dir);
      const r = await rotateParticipantKeys(Accreditor.paths(dir).keys, a.keys, a.log, { ...(o.next ? { nextPath: o.next } : {}), ...(o.after ? { afterPath: o.after } : {}) });
      console.log(`ключи сменены: набор ${r.rotation.n}, did тот же (${a.did}). Новый запасной секрет — унесите с машины.`);
      break;
    }
    case 'log': { for (const r of await (await Accreditor.open(dir)).log.list()) console.log(`#${r.seq}  ${r.created_at}  ${r.type}  ${JSON.stringify(r.body)}`); break; }
    default: console.log(HELP); if (cmd && !o.help) process.exit(2);
  }
} catch (e) {
  console.error('ошибка:', (e as Error).message);
  process.exit(1);
}
