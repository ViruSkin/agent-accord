// Командная строка узла (общая для любых организаций).
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { Node } from './node.ts';
import { startServer } from './server.ts';
import type { Did, Json } from 'aox-core';

const HELP = `aox-node — узел организации AOX

Использование: bun run cli <команда> [параметры]    данные: --data <папка> или AOX_DATA (по умолчанию ./data)

  init [--public-url http://127.0.0.1:7400]   создать ключи и журнал
  info                                         did, паспорт, индексаторы, записи
  serve [--port 7400] [--host 127.0.0.1]       отдавать журнал (aox.log.get)

  credential-apply --verifier <did>=<url> --claims <файл.json>   заявка на паспорт организации
  credential-wait                              дождаться решения верификатора (паспорт придёт сам)

  schemas --indexer <did>=<url>                получить и запомнить схемы индексатора
  publish --indexer <did> --schema <имя|id> --type <тип> --file <тело.json>   опубликовать запись по схеме
  register --indexer <did> [--disclose organization,legal_name]   зарегистрироваться у индексатора
                                               (дальше индексатор сам получает новые записи по подписке)
  log                                          журнал

  deals                                        соглашения узла
  review <id-соглашения> --role <роль> --rating 1..5 --text <текст>   отзыв о стороне закрытой сделки
  deposit <id-соглашения> <сумма>              внести залог в сделку (например, плату арбитру, чтобы оспорить спор)
  fact <id-соглашения> <событие> [--payload <json>] [--role <роль>]   сообщить леджеру факт исполнения
                                               (изменения оплаты узел получает сам: их печатает serve)
`;

const { values: o, positionals: [cmd, a1, a2] } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, 'public-url': { type: 'string' },
    verifier: { type: 'string' }, claims: { type: 'string' }, indexer: { type: 'string' }, schema: { type: 'string' },
    type: { type: 'string' }, file: { type: 'string' }, disclose: { type: 'string' }, role: { type: 'string' }, payload: { type: 'string' }, rating: { type: 'string' }, text: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  },
});
const dir = o.data ?? process.env.AOX_DATA ?? 'data';
const need = (v: string | undefined, what: string): string => { if (!v) { console.error(`нужно указать ${what}`); process.exit(2); } return v; };
const pair = (s: string): [Did, string] => { const i = s.indexOf('='); if (i < 0) throw new Error('ожидается <did>=<url>'); return [s.slice(0, i) as Did, s.slice(i + 1)]; };
const json = (f: string) => JSON.parse(readFileSync(f, 'utf8')) as Json;

try {
  switch (cmd) {
    case 'init': { const n = await Node.init(dir, { public_url: o['public-url'] ?? null }); console.log(`создан узел ${n.did}`); break; }
    case 'info': {
      const n = await Node.open(dir); const c = n.credentialState(); const h = await n.log.head();
      console.log(`did: ${n.did}\npublic_url: ${n.config().public_url ?? '—'}\nпаспорт: ${c ? c.status + (c.credential ? ', до ' + c.credential.expires_at : '') : 'не запрашивался'}\nзаписей: ${h ? h.seq + 1 : 0}`);
      for (const ix of n.indexers()) console.log(`индексатор ${ix.did} (${ix.url}): схемы ${ix.schemas.map(s => s.name + ' v' + s.version).join(', ')}; ${ix.registered_at ? 'зарегистрирован, дочитано до seq ' + ix.last_receipt?.seq : 'не зарегистрирован'}`);
      break;
    }
    case 'serve': {
      const n = await Node.open(dir);
      const s = startServer(n, Number(o.port ?? 7400), o.host ?? '127.0.0.1');
      n.onEscrow(u => console.log(`${new Date().toISOString()}  ${u.escrow?.id ?? ''}  ${u.change.kind === 'fact' ? 'факт «' + u.change.fact.event + '» от ' + u.change.fact.role : u.change.kind}`));
      console.log(`узел ${n.did} слушает http://${s.hostname}:${s.port}`);
      break;
    }
    case 'credential-apply': {
      const [did, url] = pair(need(o.verifier, '--verifier <did>=<url>'));
      const s = await (await Node.open(dir)).applyCredential(did, url, json(need(o.claims, '--claims')) as Record<string, Json>);
      console.log(`заявка подана: ${s.application_id} (${s.status}). Дождаться решения: credential-wait`);
      break;
    }
    case 'credential-wait': { console.log('жду решения верификатора…'); const s = await (await Node.open(dir)).awaitCredential(); console.log(`статус: ${s.status}${s.credential ? ', паспорт ' + s.credential.id + ' до ' + s.credential.expires_at : ''}`); break; }
    case 'schemas': {
      const [did, url] = pair(need(o.indexer, '--indexer <did>=<url>'));
      for (const s of (await (await Node.open(dir)).fetchSchemas(did, url)).schemas) console.log(`${s.name} v${s.version}: ${s.id}  [${Object.keys(s.body.record_types).join(', ')}]`);
      break;
    }
    case 'publish': {
      const r = await (await Node.open(dir)).publish(need(o.indexer, '--indexer') as Did, need(o.schema, '--schema'), need(o.type, '--type'), json(need(o.file, '--file')));
      console.log(`опубликовано: #${r.seq} ${r.type}`);
      break;
    }
    case 'register': {
      const n = await Node.open(dir);
      const r = await n.register(need(o.indexer, '--indexer') as Did, (o.disclose ?? 'organization').split(','));
      n.stopIndexers();   // разовая команда: подписку на квитанции держит служба узла, а не командная строка
      console.log(`зарегистрирован: дочитано до seq ${r.seq}, принято ${r.accepted.length}, отклонено ${r.rejected.length}`);
      for (const x of r.rejected) console.log(`  отклонено ${x.id}: ${x.errors.join('; ')}`);
      break;
    }
    case 'log': { for (const r of await (await Node.open(dir)).log.list()) console.log(`#${r.seq}  ${r.created_at}  ${r.type}  ${JSON.stringify(r.body).slice(0, 160)}`); break; }
    case 'review': { const r = await (await Node.open(dir)).review({ agreement: need(a1, 'id соглашения'), role: need(o.role, '--role'), rating: Number(need(o.rating, '--rating')), text: o.text ?? '' }); console.log(`отзыв записан: #${r.seq}`); process.exit(0); }
    case 'deposit': { const e = await (await Node.open(dir)).deposit(need(a1, 'id соглашения') as never, Number(need(a2, 'сумма')), o.role); console.log(`залог внесён; залоги: ${e.deposits.map(d => d.role + '=' + d.amount).join(', ')}`); break; }
    case 'deals': for (const d of (await Node.open(dir)).deals().deals()) console.log(`${d.id}  ${d.status}  роли: ${Object.entries(d.agreement.offer.roles).map(([r, x]) => r + (x === d.agreement.offer.author ? '*' : '')).join(', ')}  ${d.updated_at}`); break;
    case 'fact': {
      const e = await (await Node.open(dir)).fact(need(a1, 'id соглашения') as never, need(a2, 'событие'), o.payload ? JSON.parse(o.payload) as Json : null, o.role);
      console.log(`оплата: ${e.state}; выплаты: ${e.payouts.map(p => p.role + '=' + (p.paid ?? '—')).join(', ')}`);
      break;
    }
    default: console.log(HELP); if (cmd && !o.help) process.exit(2);
  }
} catch (e) {
  console.error('ошибка:', (e as Error).message);
  process.exit(1);
}
