// Обмен валют у агента клиента (профиль exchange/v0, ADR 0087): пары — в каталоге, курс — в котировке обменника
// (с паспортом и лицензией на обмен). Агент блокирует свою валюту строкой обменнику; в плане — скрытое условие залога
// обменника (валюта и сумма к выдаче), его проверяет сеть: залог отвечает ему — обе строки к выплате разом, без
// действий клиента; нет — к сроку каждому его внесённое назад.
import { verifyCredentialBundle, type Did, type Json, type Quote, type HashId } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import type { Agent, Hit } from '../../src/agent.ts';
import { PROFILE, FX_CLAIM, PAYOUT, MAX_DEPOSIT_MS, exchangePlan, exchangeCommit, getAmount, type Money, type ExchangeQuoteTerms } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface CheckedExchange { exchanger: Did; url: string; quote: Quote; terms: ExchangeQuoteTerms }
export type ExchangeOutcome = { result: 'exchanged'; got: Money } | { result: 'refunded'; reason: string };

/**
 * Котировка по находке (exchange.pair): обменник с лицензией на обмен, пара и сумма — те, что просили, к выдаче —
 * ровно по курсу котировки; min_get — меньше этого агент не меняет.
 */
export async function quoteExchange(agent: Agent, hit: Hit, o: { give: Money; get: string; min_get?: number }): Promise<CheckedExchange> {
  if (!hit.url) throw new Error('у обменника неизвестен адрес');
  const pair = hit.record.body as unknown as { give: string; get: string; min: number; max: number };
  if (pair.give !== o.give.currency || pair.get !== o.get) throw new Error('у обменника нет этой пары');
  const quote = await agent.deals.requestQuote(hit.author, hit.url, { give: o.give, get: o.get } as unknown as Json);
  const t = quote.terms as unknown as ExchangeQuoteTerms;
  const v = verifyCredentialBundle(t.credential, hit.author, (await agent.trust()).view);
  if (!v.ok) throw new Error(`паспорт обменника: ${v.errors.join('; ')}`);
  if (v.claims[FX_CLAIM] !== true) throw new Error('у обменника нет лицензии на обмен');
  if (t.give.amount !== o.give.amount || t.give.currency !== o.give.currency || t.get.currency !== o.get) throw new Error('котировка — не на эту сумму или пару');
  if (t.get.amount !== getAmount(t.give.amount, t.rate_e6)) throw new Error('сумма к выдаче не сходится с курсом');
  if (o.min_get !== undefined && t.get.amount < o.min_get) throw new Error(`по курсу обменника выйдет ${t.get.amount}, меньше ${o.min_get}`);
  if (!(t.plan.deposit_ms > 0 && t.plan.deposit_ms <= MAX_DEPOSIT_MS)) throw new Error('срок залога обменника — слишком долгий');
  if (!/^0x[0-9a-f]{64}$/.test(t.salt) || /^0x0+$/.test(t.salt)) throw new Error('в котировке нет соли скрытого условия');
  return { exchanger: hit.author, url: hit.url, quote, terms: t };
}

/** Лучшая котировка из нескольких: больше всего к выдаче. */
export const bestExchange = (cs: CheckedExchange[]) => cs.reduce<CheckedExchange | null>((b, c) => !b || c.terms.get.amount > b.terms.get.amount ? c : b, null);

/**
 * Обменять: соглашение, блокировка своей строки обменнику. done — итог, когда сделка закрыта: обменяно (каждому
 * своя валюта) или всё назад (залога, отвечающего условию, к сроку нет).
 */
export async function exchange(agent: Agent, c: CheckedExchange, o: { chain: ChainRef }): Promise<{ id: HashId; done: Promise<ExchangeOutcome> }> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const ref = `exchange:${c.quote.id}`;
  const me = agent.dealKey(ref);
  const t = c.terms;
  const terms = {
    give: t.give, get: t.get, rate_e6: t.rate_e6, exchanger_url: c.url,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: t.give.currency, plan: exchangePlan({ ...t.plan, commit: exchangeCommit(t.get, t.salt) }),
      keys: { client: me, exchanger: t.deal_key }, pay_to: { client: agent.payTo(), exchanger: t.pay_to } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { client: agent.did, exchanger: c.exchanger }, terms, quotes: [c.quote], urls: { [c.exchanger]: c.url } });
  if (!res.ok) throw new Error(`обмен не принят: ${res.refusals.map(x => x.reason).join('; ')}`);
  const id = res.id;
  agent.party!.bind(ref, id);
  let seen: string | null = null;
  const done = new Promise<ExchangeOutcome>(resolve => {
    const off = agent.onDeals((e: DealEvent) => {
      if (e.escrow !== id) return;
      // своя строка — для объяснения итога; освобождает её сеть по скрытому условию, не агент
      if (e.kind === 'line' && e.line?.payout === PAYOUT.client && e.line.opening?.recipient.owner === agent.payTo().owner) {
        const op = e.line.opening;
        if (op.currency !== t.get.currency || op.cap < t.get.amount) seen = `обменник внёс ${op.cap} ${op.currency} вместо ${t.get.amount} ${t.get.currency}`;
      }
      if (e.kind === 'closed') {
        off();
        const refunded = (e.change.closure as { refunded?: boolean } | null)?.refunded;
        resolve(refunded ? { result: 'refunded', reason: seen ?? 'залог обменника не пришёл к сроку' } : { result: 'exchanged', got: t.get });
      }
    }, { replay: true });
  });
  const f = await agent.deals.fund(id, [{ cap: t.give.amount, to: t.pay_to }]);
  if (!f.ok) throw new Error(`оплата не заблокирована: ${f.error}`);
  return { id, done };
}
