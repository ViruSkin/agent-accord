// Командная строка узла (общая для любых организаций).
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { Node } from './node.ts';
import { startServer } from './server.ts';
import { meetingFromQr, type Did, type Json } from 'accord-core';

const HELP = `accord-node — узел организации Accord

Использование: bun run cli <команда> [параметры]    данные: --data <папка> или ACCORD_DATA (по умолчанию ./data)

  init [--public-url http://127.0.0.1:7400]   создать ключи и журнал
  info                                         did, паспорт, индексаторы, записи
  serve [--port 7400] [--host 127.0.0.1]       отдавать журнал (accord.log.get)

  credential-apply --verifier <did>=<url> --claims <файл.json> [--kind vehicle]   заявка на паспорт организации (или машины)
  credential-wait                              дождаться решения верификатора (паспорт придёт сам)

  schemas --indexer <did>=<url>                получить и запомнить схемы индексатора
  publish --indexer <did> --schema <имя|id> --type <тип> --file <тело.json>   опубликовать запись по схеме
  register --indexer <did> [--disclose organization,legal_name]   зарегистрироваться у индексатора
                                               (дальше индексатор сам получает новые записи по подписке)
  log                                          журнал
  keys rotate [--next <файл>] [--after <файл>]   сменить ключи (did тот же): запись о смене — в журнал;
                                               подключённому к сети — объявление сети (keys.rotate)

  deals                                        соглашения узла
  review <id-соглашения> --role <роль> --rating 1..5 --text <текст>   отзыв о стороне закрытой сделки
  chain --url <url узла сети> --id <имя сети>   подключение к сети Accord (запоминается)
  fact <id-соглашения> <событие> [--payload <json>] [--role <роль>] [--meeting <код встречи>]   факт исполнения в сеть;
                                    --meeting — готовое подтверждение встречи строкой (отладка; планы с near его не примут — ADR 0026)
                                               (события сделок узел получает сам: их печатает serve;
                                               залоги и свои выплаты узел вносит и забирает сам)
`;

const { values: o, positionals: [cmd, a1, a2] } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, 'public-url': { type: 'string' }, next: { type: 'string' }, after: { type: 'string' }, 
    verifier: { type: 'string' }, claims: { type: 'string' }, kind: { type: 'string' }, indexer: { type: 'string' }, schema: { type: 'string' },
    type: { type: 'string' }, file: { type: 'string' }, url: { type: 'string' }, id: { type: 'string' }, disclose: { type: 'string' }, role: { type: 'string' }, payload: { type: 'string' }, meeting: { type: 'string' }, rating: { type: 'string' }, text: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  },
});
const dir = o.data ?? process.env.ACCORD_DATA ?? 'data';
const need = (v: string | undefined, what: string): string => { if (!v) { console.error(`нужно указать ${what}`); process.exit(2); } return v; };
const pair = (s: string): [Did, string] => { const i = s.indexOf('='); if (i < 0) throw new Error('ожидается <did>=<url>'); return [s.slice(0, i) as Did, s.slice(i + 1)]; };
const json = (f: string) => JSON.parse(readFileSync(f, 'utf8')) as Json;

try {
  switch (cmd) {
    case 'keys': {
      if (a1 !== 'rotate') throw new Error('keys rotate [--next <файл>] [--after <файл>]');
      const n = await Node.open(dir), ch = n.config().chain;
      if (ch) await n.connectChain(ch);
      const r = await n.rotateKeys({ ...(o.next ? { nextPath: o.next } : {}), ...(o.after ? { afterPath: o.after } : {}) });
      console.log(`ключи сменены: набор ${r.rotation.n}, did тот же (${n.did}). Новый запасной секрет — унесите с машины.`);
      process.exit(0);
    }
    case 'init': { const n = await Node.init(dir, { public_url: o['public-url'] ?? null }); console.log(`создан узел ${n.did}`); break; }
    case 'info': {
      const n = await Node.open(dir); const c = n.credentialState(); const h = await n.log.head();
      console.log(`did: ${n.did}\npublic_url: ${n.config().public_url ?? '—'}\nпаспорт: ${c ? c.status + (c.credential ? ', до ' + c.credential.expires_at : '') : 'не запрашивался'}\nзаписей: ${h ? h.seq + 1 : 0}`);
      for (const ix of n.indexers()) console.log(`индексатор ${ix.did} (${ix.url}): схемы ${ix.schemas.map(s => s.name + ' v' + s.version).join(', ')}; ${ix.registered_at ? 'зарегистрирован, дочитано до seq ' + ix.last_receipt?.seq : 'не зарегистрирован'}`);
      break;
    }
    case 'chain': { const n = await Node.open(dir); n.setConfig({ chain: { url: need(o.url, '--url'), chain: need(o.id, '--id') } }); console.log('сеть запомнена'); break; }
    case 'serve': {
      const n = await Node.open(dir);
      const c = n.config().chain;
      if (c) await n.connectChain(c);
      const s = startServer(n, Number(o.port ?? 7400), o.host ?? '127.0.0.1');
      n.onEscrow(e => console.log(`${new Date().toISOString()}  ${e.escrow}  ${e.kind === 'fact' ? 'факт «' + String((e.change.fact as { event?: string } | null)?.event) + '»' : e.kind}`));
      console.log(`узел ${n.did} слушает http://${s.hostname}:${s.port}`);
      break;
    }
    case 'credential-apply': {
      const [did, url] = pair(need(o.verifier, '--verifier <did>=<url>'));
      const s = await (await Node.open(dir)).applyCredential(did, url, json(need(o.claims, '--claims')) as Record<string, Json>, o.kind === 'vehicle' || o.kind === 'person' ? o.kind : 'organization');
      console.log(`заявка подана: ${s.application_id} (${s.status}). Дождаться решения: credential-wait`);
      break;
    }
    case 'passport-bind': {
      // привязать паспорт организации к счёту в сети: операции считаются по лимиту организации
      const n = await Node.open(dir); const c = n.config().chain; if (!c) throw new Error('узел не подключён к сети — сначала chain');
      await n.connectChain(c); const r = await n.bindPassport(); console.log(r.ok ? 'паспорт привязан в сети' : `отказ: ${r.error}`); process.exit(r.ok ? 0 : 1);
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
    case 'deals': for (const d of (await Node.open(dir)).deals().deals()) console.log(`${d.id}  ${d.status}  роли: ${Object.entries(d.agreement.offer.roles).map(([r, x]) => r + (x === d.agreement.offer.author ? '*' : '')).join(', ')}  ${d.updated_at}`); break;
    case 'fact': {
      const n = await Node.open(dir);
      const c = n.config().chain;
      if (!c) throw new Error('узел не подключён к сети: chain --url … --id …');
      await n.connectChain(c);
      const data = { ...(o.payload ? JSON.parse(o.payload) as Record<string, Json> : {}), ...(o.meeting ? { cosign: meetingFromQr(o.meeting) as unknown as Json } : {}) };
      const r = await n.fact(need(a1, 'id соглашения') as never, need(a2, 'событие'), data, o.role);
      n.stopWatching();
      console.log(r.ok ? `факт в блоке ${r.height}` : `отказ: ${r.error}`);
      break;
    }
    default: console.log(HELP); if (cmd && !o.help) process.exit(2);
  }
} catch (e) {
  console.error('ошибка:', (e as Error).message);
  process.exit(1);
}
