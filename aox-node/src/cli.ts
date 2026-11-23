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
  credential-fetch                             забрать паспорт, если выдан

  schemas --indexer <did>=<url>                получить и запомнить схемы индексатора
  publish --indexer <did> --schema <имя|id> --type <тип> --file <тело.json>   опубликовать запись по схеме
  register --indexer <did> [--disclose organization,legal_name]   зарегистрироваться у индексатора
  sync --indexer <did>                         сообщить индексатору о новых записях
  log                                          журнал
`;

const { values: o, positionals: [cmd] } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, 'public-url': { type: 'string' },
    verifier: { type: 'string' }, claims: { type: 'string' }, indexer: { type: 'string' }, schema: { type: 'string' },
    type: { type: 'string' }, file: { type: 'string' }, disclose: { type: 'string' }, help: { type: 'boolean', short: 'h' },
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
    case 'serve': { const n = await Node.open(dir); const s = startServer(n, Number(o.port ?? 7400), o.host ?? '127.0.0.1'); console.log(`узел ${n.did} слушает http://${s.hostname}:${s.port}`); break; }
    case 'credential-apply': {
      const [did, url] = pair(need(o.verifier, '--verifier <did>=<url>'));
      const s = await (await Node.open(dir)).applyCredential(did, url, json(need(o.claims, '--claims')) as Record<string, Json>);
      console.log(`заявка подана: ${s.application_id} (${s.status}). Ждите одобрения оператором верификатора, затем credential-fetch`);
      break;
    }
    case 'credential-fetch': { const s = await (await Node.open(dir)).fetchCredential(); console.log(`статус: ${s.status}${s.credential ? ', паспорт ' + s.credential.id + ' до ' + s.credential.expires_at : ''}`); break; }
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
      const r = await (await Node.open(dir)).register(need(o.indexer, '--indexer') as Did, (o.disclose ?? 'organization').split(','));
      console.log(`зарегистрирован: дочитано до seq ${r.seq}, принято ${r.accepted.length}, отклонено ${r.rejected.length}`);
      for (const x of r.rejected) console.log(`  отклонено ${x.id}: ${x.errors.join('; ')}`);
      break;
    }
    case 'sync': {
      const r = await (await Node.open(dir)).sync(need(o.indexer, '--indexer') as Did);
      console.log(`дочитано до seq ${r.seq}, принято ${r.accepted.length}, отклонено ${r.rejected.length}`);
      break;
    }
    case 'log': { for (const r of await (await Node.open(dir)).log.list()) console.log(`#${r.seq}  ${r.created_at}  ${r.type}  ${JSON.stringify(r.body).slice(0, 160)}`); break; }
    default: console.log(HELP); if (cmd && !o.help) process.exit(2);
  }
} catch (e) {
  console.error('ошибка:', (e as Error).message);
  process.exit(1);
}
