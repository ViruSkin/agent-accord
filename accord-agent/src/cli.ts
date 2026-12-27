// Командная строка агента — для ручной проверки. «Мозг» агента (ИИ) подключается поверх этого фреймворка.
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { Agent, type QueryTemplate } from './agent.ts';
import { describeHit } from './format.ts';
import { shutdownZk } from '../../accord-chain/src/index.ts';
import type { Did, Json } from 'accord-core';

const HELP = `accord-agent — агент человека

Использование: bun run cli <команда> [параметры]    данные: --data <папка> или ACCORD_DATA (по умолчанию ./data)

  init                                          создать ключи
  info                                          did, паспорт, индексаторы
  indexer-add <url> | <did>=<url>               добавить индексатор по ссылке (и получить его схемы)
  schemas                                       схемы всех индексаторов
  search --query <файл.json> [--indexer <did>]  поиск по шаблону запроса (схема по имени); по умолчанию — свой список узлов и все индексаторы

  accreditor-add <did>=<url>                    доверенный аккредитор: по нему агент сам проверяет паспорта узлов
  node-add <url>                                добавить узел (магазин, доставку) в свой список: паспорт, схемы, журнал
  nodes                                         свой список узлов
  node-remove <did>                             убрать узел из своего списка
  credential-apply --verifier <did>=<url> --claims <файл.json>   заявка на паспорт человека
  credential-wait                               дождаться решения верификатора (паспорт придёт сам)

  deals                                         соглашения
  fact <id> <событие> [--payload <json>] --chain <url> --chain-id <сеть>   факт в сеть (например, received или disputed)
  watch --chain <url> --chain-id <сеть>         события сделок в сети сразу (Ctrl+C — выход)

  bank-set <did>=<url>                          свой банк-эмитент: недостающее для оплаты банк выпускает со счёта в момент сделки (ADR 0102)
  bank-fund <сумма> --currency <код> --chain <url> --chain-id <сеть>       пополнить кошелёк со счёта в банке
  cash-out <сумма> --currency <код> --chain <url> --chain-id <сеть>        вывести из кошелька на счёт в банке
`;

const { values: o, positionals: [cmd, arg, arg2] } = parseArgs({
  allowPositionals: true,
  options: { data: { type: 'string' }, query: { type: 'string' }, indexer: { type: 'string' }, verifier: { type: 'string' }, claims: { type: 'string' }, payload: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' }, currency: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
});
const dir = o.data ?? process.env.ACCORD_DATA ?? 'data';
const pair = (s: string): [Did, string] => { const i = s.indexOf('='); if (i < 0) throw new Error('ожидается <did>=<url>'); return [s.slice(0, i) as Did, s.slice(i + 1)]; };
const need = (v: string | undefined, what: string): string => { if (!v) { console.error(`нужно указать ${what}`); process.exit(2); } return v; };

try {
  switch (cmd) {
    case 'init': console.log(`создан агент ${(await Agent.init(dir)).did}`); break;
    case 'info': {
      const a = await Agent.open(dir); const c = a.credentialState();
      console.log(`did: ${a.did}\nпаспорт: ${c ? c.status : 'не запрашивался'}`);
      for (const ix of a.indexers()) console.log(`индексатор ${ix.did} ${ix.url}: ${ix.schemas.map(s => s.name + ' v' + s.version).join(', ')}`);
      for (const n of a.nodes.list()) console.log(`свой узел ${n.did} ${n.url}: ${String(n.claims.legal_name ?? n.name)}${n.dropped ? ' — выпал: ' + n.dropped : ''}`);
      break;
    }
    case 'accreditor-add': { const [d, u] = pair(need(arg, '<did>=<url>')); (await Agent.open(dir)).addAccreditor(d, u); console.log('аккредитор добавлен'); break; }
    case 'node-add': {
      const a = await Agent.open(dir);
      const n = await a.nodes.add(need(arg, '<url>'));
      a.close();
      console.log(`добавлен: ${String(n.claims.legal_name ?? n.name)} (${n.did}), паспорт до ${n.credential.expires_at}`);
      process.exit(0);
    }
    case 'nodes': for (const n of (await Agent.open(dir)).nodes.list()) console.log(`${n.did}  ${n.url}  ${String(n.claims.legal_name ?? n.name)}${n.dropped ? '  ВЫПАЛ: ' + n.dropped : ''}`); break;
    case 'node-remove': (await Agent.open(dir)).nodes.remove(need(arg, '<did>') as Did); console.log('убран'); break;
    case 'indexer-add': { const v = need(arg, '<url>'); const e = v.startsWith('did:') ? await (await Agent.open(dir)).addIndexer(...pair(v)) : await (await Agent.open(dir)).addIndexer(v); console.log(`добавлен, схемы: ${e.schemas.map(s => s.name).join(', ')}`); break; }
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
      } else { await a.nodes.start(); ({ outcomes, hits } = await a.searchEverywhere(t)); a.close(); }
      if (o.json) { console.log(JSON.stringify(hits.map(h => ({ indexer: h.indexer, author: h.author, id: h.id, variants: h.variants, distance_m: h.distance_m, body: h.record.body })), null, 2)); break; }
      for (const out of outcomes) console.log(`${out.own ? 'свой список' : 'индексатор ' + out.indexer.slice(0, 24) + '…'}: найдено ${out.total}${out.errors.length ? ', ОТВЕТ НЕ ПРОШЁЛ ПРОВЕРКУ: ' + out.errors.join('; ') : ''}`);
      for (const r of Agent.compare(outcomes)) console.log(`  ! ${r.indexer.slice(0, 24)}… не показал ${r.missing.length} записей, которые показали другие`);
      hits.forEach((h, i) => console.log(`${i + 1}. ${describeHit(h)}`));
      break;
    }
    case 'credential-apply': { const [d, u] = pair(need(o.verifier, '--verifier')); const s = await (await Agent.open(dir)).applyCredential(d, u, JSON.parse(readFileSync(need(o.claims, '--claims'), 'utf8')) as Record<string, Json>); console.log(`заявка подана: ${s.application_id}`); break; }
    case 'credential-wait': console.log('жду решения верификатора…'); console.log(`статус: ${(await (await Agent.open(dir)).awaitCredential()).status}`); break;
    case 'deals': for (const d of (await Agent.open(dir)).deals.agreements()) console.log(`${d.id}  ${d.agreement.offer.profile}  стороны: ${Object.keys(d.agreement.offer.roles).join(', ')}`); break;
    case 'fact': {
      const a = await Agent.open(dir);
      await a.connectChain({ url: need(o.chain, '--chain <url узла сети>'), chain: need(o['chain-id'], '--chain-id <имя сети>') });
      const r = await a.deals.fact(need(arg, 'id') as never, need(arg2, 'событие'), o.payload ? JSON.parse(o.payload) as Record<string, Json> : {});
      a.disconnectChain();
      console.log(r.ok ? `факт в блоке ${r.height}` : `отказ: ${r.error}`);
      break;
    }
    case 'watch': {
      const a = await Agent.open(dir);
      await a.connectChain({ url: need(o.chain, '--chain <url узла сети>'), chain: need(o['chain-id'], '--chain-id <имя сети>') });
      a.deals.watch(e => {
        const what = e.kind === 'fact' ? `факт «${String((e.change.fact as { event?: string } | null)?.event)}»` : e.kind === 'line' ? `строка: ${e.line?.opening?.cap ?? '?'}` : e.kind;
        console.log(`${new Date().toISOString()}  ${e.escrow}  ${what}`);
      });
      console.log('слежу за сделками…');
      break;
    }
    case 'bank-set': { const [d, u] = pair(need(arg, '<did>=<url>')); (await Agent.open(dir)).setBankAccount({ did: d, url: u }); console.log('банк задан: оплата — со счёта, выплаты — на счёт'); break; }
    case 'bank-fund': case 'cash-out': {
      const a = await Agent.open(dir), amount = Number(need(arg, '<сумма>')), cur = need(o.currency, '--currency <код>');
      if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('сумма — целое число в минимальных единицах');
      await a.connectChain({ url: need(o.chain, '--chain <url узла сети>'), chain: need(o['chain-id'], '--chain-id <имя сети>') });
      try {
        if (cmd === 'bank-fund') console.log(`кошелёк пополнен со счёта: ${(await a.fundFromBank(amount, cur)).tx}`);
        else { const r = await a.cashOut(amount, cur); console.log(`на счёт зачислено ${r.amount} ${r.currency}`); }
        console.log(`в кошельке: ${a.party!.wallet.balance(cur)} ${cur}`);
      } finally { a.disconnectChain(); await shutdownZk(); }   // доказатель держит процесс
      break;
    }
    default: console.log(HELP); if (cmd && !o.help) process.exit(2);
  }
} catch (e) {
  console.error('ошибка:', (e as Error).message);
  process.exit(1);
}
