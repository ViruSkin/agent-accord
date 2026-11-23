// Командная строка агента — для ручной проверки. «Мозг» агента (ИИ) подключается поверх этого фреймворка.
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { Agent, type QueryTemplate } from './agent.ts';
import { describeHit } from './format.ts';
import type { Did, Json } from 'aox-core';

const HELP = `aox-agent — агент человека

Использование: bun run cli <команда> [параметры]    данные: --data <папка> или AOX_DATA (по умолчанию ./data)

  init                                          создать ключи
  info                                          did, паспорт, индексаторы
  indexer-add <did>=<url>                       добавить индексатор (и получить его схемы)
  schemas                                       схемы всех индексаторов
  search --query <файл.json> [--indexer <did>]  поиск по шаблону запроса (схема по имени); по умолчанию — везде
  credential-apply --verifier <did>=<url> --claims <файл.json>   заявка на паспорт человека
  credential-wait                               дождаться решения верификатора (паспорт придёт сам)

  deals                                         соглашения
  fund <id>                                     заблокировать оплату по соглашению
  fact <id> <событие> [--payload <json>]        сообщить факт (например, received или disputed)
  escrow <id>                                   состояние оплаты
  watch                                         показывать изменения оплаты и факты по сделкам сразу (Ctrl+C — выход)
`;

const { values: o, positionals: [cmd, arg, arg2] } = parseArgs({
  allowPositionals: true,
  options: { data: { type: 'string' }, query: { type: 'string' }, indexer: { type: 'string' }, verifier: { type: 'string' }, claims: { type: 'string' }, payload: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
});
const dir = o.data ?? process.env.AOX_DATA ?? 'data';
const pair = (s: string): [Did, string] => { const i = s.indexOf('='); if (i < 0) throw new Error('ожидается <did>=<url>'); return [s.slice(0, i) as Did, s.slice(i + 1)]; };
const need = (v: string | undefined, what: string): string => { if (!v) { console.error(`нужно указать ${what}`); process.exit(2); } return v; };

try {
  switch (cmd) {
    case 'init': console.log(`создан агент ${(await Agent.init(dir)).did}`); break;
    case 'info': {
      const a = await Agent.open(dir); const c = a.credentialState();
      console.log(`did: ${a.did}\nпаспорт: ${c ? c.status : 'не запрашивался'}`);
      for (const ix of a.indexers()) console.log(`индексатор ${ix.did} ${ix.url}: ${ix.schemas.map(s => s.name + ' v' + s.version).join(', ')}`);
      break;
    }
    case 'indexer-add': { const [d, u] = pair(need(arg, '<did>=<url>')); const e = await (await Agent.open(dir)).addIndexer(d, u); console.log(`добавлен, схемы: ${e.schemas.map(s => s.name).join(', ')}`); break; }
    case 'schemas': for (const ix of (await Agent.open(dir)).indexers()) for (const s of ix.schemas) console.log(`${ix.did.slice(0, 24)}…  ${s.name} v${s.version}  [${Object.keys(s.body.record_types).join(', ')}]`); break;
    case 'search': {
      const a = await Agent.open(dir);
      const t = JSON.parse(readFileSync(need(o.query, '--query'), 'utf8')) as QueryTemplate;
      let outcomes, hits;
      if (o.indexer) {
        const b = a.bind(o.indexer as Did, t);
        if (!b) throw new Error('у индексатора нет такой схемы');
        const r = await a.searchAllPages(o.indexer as Did, b.query, b.schema);
        outcomes = [r]; hits = r.hits;
      } else ({ outcomes, hits } = await a.searchEverywhere(t));
      if (o.json) { console.log(JSON.stringify(hits.map(h => ({ indexer: h.indexer, author: h.author, id: h.id, variants: h.variants, distance_m: h.distance_m, body: h.record.body })), null, 2)); break; }
      for (const out of outcomes) console.log(`индексатор ${out.indexer.slice(0, 24)}…: найдено ${out.total}${out.errors.length ? ', ОТВЕТ НЕ ПРОШЁЛ ПРОВЕРКУ: ' + out.errors.join('; ') : ''}`);
      for (const r of Agent.compare(outcomes)) console.log(`  ! ${r.indexer.slice(0, 24)}… не показал ${r.missing.length} записей, которые показали другие`);
      hits.forEach((h, i) => console.log(`${i + 1}. ${describeHit(h)}`));
      break;
    }
    case 'credential-apply': { const [d, u] = pair(need(o.verifier, '--verifier')); const s = await (await Agent.open(dir)).applyCredential(d, u, JSON.parse(readFileSync(need(o.claims, '--claims'), 'utf8')) as Record<string, Json>); console.log(`заявка подана: ${s.application_id}`); break; }
    case 'credential-wait': console.log('жду решения верификатора…'); console.log(`статус: ${(await (await Agent.open(dir)).awaitCredential()).status}`); break;
    case 'deals': for (const d of (await Agent.open(dir)).deals.agreements()) console.log(`${d.id}  ${d.agreement.offer.profile}  стороны: ${Object.keys(d.agreement.offer.roles).join(', ')}`); break;
    case 'fund': { const e = await (await Agent.open(dir)).deals.fund(need(arg, 'id') as never); console.log(`заблокировано ${e.locked} ${e.currency}, состояние ${e.state}`); break; }
    case 'fact': { const e = await (await Agent.open(dir)).deals.fact(need(arg, 'id') as never, need(arg2, 'событие'), o.payload ? JSON.parse(o.payload) as Json : null); console.log(`оплата: ${e.state}`); break; }
    case 'watch': {
      const a = await Agent.open(dir);
      await a.deals.watch(u => {
        const c = u.change;
        const what = c.kind === 'fact' ? `факт «${c.fact.event}» от ${c.fact.role}` : c.kind === 'payout' ? `выплата ${c.role}: ${c.amount}` : c.kind === 'refund' ? `возврат: ${c.amount}` : c.kind === 'closed' ? `закрыто: ${c.state}` : c.kind;
        console.log(`${new Date().toISOString()}  ${u.escrow?.id ?? ''}  ${what}`);
      });
      console.log('слежу за сделками…');
      break;
    }
    case 'escrow': console.log(JSON.stringify(await (await Agent.open(dir)).deals.escrow(need(arg, 'id') as never), null, 2)); break;
    default: console.log(HELP); if (cmd && !o.help) process.exit(2);
  }
} catch (e) {
  console.error('ошибка:', (e as Error).message);
  process.exit(1);
}
