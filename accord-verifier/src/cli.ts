// Командная строка оператора верификатора.
import { parseArgs } from 'node:util';
import { HttpChannel, rotateParticipantKeys, type CredentialKind, type Did } from 'accord-core';
import { Verifier } from './verifier.ts';
import { startServer } from './server.ts';

const HELP = `accord-verifier — верификатор Accord: проверяет людей и организации, выдаёт паспорта

Использование: bun run cli <команда> [параметры]    данные: --data <папка> или ACCORD_DATA (по умолчанию ./data)

  init                                   создать ключи и пустой журнал отзывов
  info                                   did, аккредитация, число выданных и отозванных
  serve [--port 7200] [--host 127.0.0.1] принимать сообщения (POST /accord/v0/messages)

  apply-accreditation --accreditor <did> --url <http://…> --name <имя> [--public-url <адрес этого верификатора>]
                      [--kinds person,organization] [--contact …]
  accreditation-wait                     дождаться решения аккредитора (придёт само)

  applications [--all]                   заявки на паспорт
  show <id>                              заявка целиком: что заявитель сообщил о себе
  approve <id> [--days N]                выдать паспорт (обычный — 30 дней, адресный — 1 день, максимум 7);
                                         заявитель получит его сразу
  reject <id> --reason <текст>
  issued                                 выданные паспорта (без значений утверждений)
  revoke <id-паспорта> --reason <текст>  отозвать: запись в публичный журнал отзывов
  log                                    журнал отзывов
  keys rotate [--next <файл>] [--after <файл>]   сменить ключи (did тот же): запись о смене — в журнал;
                                         паспорта, выданные до смены, остаются верными
`;

const { values: o, positionals: [cmd, arg] } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, all: { type: 'boolean' }, days: { type: 'string' }, next: { type: 'string' }, after: { type: 'string' }, 
    reason: { type: 'string' }, accreditor: { type: 'string' }, url: { type: 'string' }, name: { type: 'string' }, kinds: { type: 'string' },
    contact: { type: 'string' }, 'public-url': { type: 'string' }, help: { type: 'boolean', short: 'h' },
  },
});
const dir = o.data ?? process.env.ACCORD_DATA ?? 'data';
const need = (v: string | undefined, what: string): string => { if (!v) { console.error(`нужно указать ${what}`); process.exit(2); } return v; };
const open = () => Verifier.open(dir);

try {
  switch (cmd) {
    case 'init': { const v = await Verifier.init(dir); console.log(`создан верификатор ${v.did}\nданные: ${dir}`); break; }
    case 'info': {
      const v = await open(); const acc = v.accreditation(); const iss = v.issued();
      console.log(`did: ${v.did}\nаккредитация: ${acc ? `${acc.status} у ${acc.accreditor}` : 'не подавалась'}\nвыдано: ${iss.length}, отозвано: ${iss.filter(i => i.revoked).length}`);
      break;
    }
    case 'serve': {
      const v = await open(); const s = startServer(v, Number(o.port ?? 7200), o.host ?? '127.0.0.1');
      console.log(`верификатор ${v.did} слушает http://${s.hostname}:${s.port}`);
      break;
    }
    case 'apply-accreditation': {
      const url = need(o.url, '--url');
      const st = await (await open()).applyForAccreditation(new HttpChannel(url), need(o.accreditor, '--accreditor') as Did, url, {
        name: need(o.name, '--name'), ...(o['public-url'] ? { url: o['public-url'] } : {}), kinds: (o.kinds ?? 'person,organization').split(',') as CredentialKind[], ...(o.contact ? { contact: o.contact } : {}),
      });
      console.log(`заявка подана: ${st.application_id}, статус ${st.status}`);
      break;
    }
    case 'accreditation-wait': { console.log('жду решения аккредитора…'); const st = await (await open()).awaitAccreditation(); console.log(`статус: ${st.status}${st.accreditation ? `, запись ${st.accreditation}` : ''}`); break; }
    case 'applications': {
      const list = (await open()).applications(o.all);
      if (!list.length) console.log('заявок нет');
      for (const a of list) console.log(`${a.id}  ${a.status.padEnd(8)}  ${a.kind.padEnd(12)}  ${a.subject}${a.audience ? '  → адресный для ' + a.audience : ''}`);
      break;
    }
    case 'show': console.log(JSON.stringify((await open()).application(need(arg, 'id заявки')), null, 2)); break;
    case 'approve': {
      const r = await (await open()).approve(need(arg, 'id заявки'), o.days ? { days: Number(o.days) } : {});
      console.log(`паспорт выдан: ${r.credential.id}, действует до ${r.credential.expires_at}; заявитель получит его сразу`);
      break;
    }
    case 'reject': { (await open()).reject(need(arg, 'id заявки'), need(o.reason, '--reason')); console.log('отклонено'); break; }
    case 'issued': {
      for (const i of (await open()).issued())
        console.log(`${i.id}  ${i.kind.padEnd(12)}  до ${i.expires_at}  ${i.revoked ? 'ОТОЗВАН ' + i.revoked.reason : 'действует'}  [${i.claim_names.join(',')}]`);
      break;
    }
    case 'revoke': { await (await open()).revoke(need(arg, 'id паспорта'), need(o.reason, '--reason')); console.log('отозван'); break; }
    case 'keys': {
      if (arg !== 'rotate') throw new Error('keys rotate [--next <файл>] [--after <файл>]');
      const v = await open();
      const r = await rotateParticipantKeys(Verifier.paths(dir).keys, v.keys, v.log, { ...(o.next ? { nextPath: o.next } : {}), ...(o.after ? { afterPath: o.after } : {}) });
      console.log(`ключи сменены: набор ${r.rotation.n}, did тот же (${v.did}). Новый запасной секрет — унесите с машины.`);
      break;
    }
    case 'log': { for (const r of await (await open()).log.list()) console.log(`#${r.seq}  ${r.created_at}  ${r.type}  ${JSON.stringify(r.body)}`); break; }
    default: console.log(HELP); if (cmd && !o.help) process.exit(2);
  }
} catch (e) {
  console.error('ошибка:', (e as Error).message);
  process.exit(1);
}
