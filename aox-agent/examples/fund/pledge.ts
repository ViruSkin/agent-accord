// Взнос в сбор средств у агента участника (профиль fund/v0, ADR 0089): котировка организатора — сбор как в каталоге,
// группа сети в котировке; взнос — своя сделка со скрытым условием «не меньше суммы взноса в валюте сбора». Итог
// приходит из сети: набралось — деньги организатору; нет — всё назад само. До решения можно передумать.
import type { Did, Json, Quote, HashId } from 'aox-core';
import { hex, randomField, type DealEvent } from '../../../aox-chain/src/index.ts';
import type { Agent, Hit } from '../../src/agent.ts';
import { PROFILE, pledgePlan, type FundQuoteTerms, type Money } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface CheckedCampaign { organizer: Did; url: string; quote: Quote; terms: FundQuoteTerms }
export type PledgeOutcome = { result: 'reached' } | { result: 'refunded'; reason: string };

/** Котировка по находке (fund.campaign): цель, наименьший взнос и срок — как в каталоге. */
export async function quoteCampaign(agent: Agent, hit: Hit): Promise<CheckedCampaign> {
  if (!hit.url) throw new Error('у организатора неизвестен адрес');
  const listed = hit.record.body as unknown as { code: string; target: Money; min_pledge: Money; withdraw_until: string; decide_at: string };
  const quote = await agent.deals.requestQuote(hit.author, hit.url, { campaign: listed.code } as unknown as Json);
  const t = quote.terms as unknown as FundQuoteTerms, c = t.campaign;
  if (c.code !== listed.code || c.target.amount !== listed.target.amount || c.target.currency !== listed.target.currency) throw new Error('котировка — не на этот сбор или не с той целью');
  if (c.min_pledge !== listed.min_pledge.amount) throw new Error('наименьший взнос не как в каталоге');
  if (Math.abs(c.decide_at - Date.parse(listed.decide_at)) > 60_000 || c.decide_at <= Date.now()) throw new Error('срок сбора не как в каталоге');
  if (Math.abs(c.withdraw_until - Date.parse(listed.withdraw_until)) > 60_000 || !(c.withdraw_until < c.decide_at)) throw new Error('срок отзыва не как в каталоге');
  if (!/^sha256:[0-9a-f]{64}$/.test(t.group)) throw new Error('в котировке нет группы сети');
  return { organizer: hit.author, url: hit.url, quote, terms: t };
}

/** Внести: соглашение и блокировка взноса со скрытым условием. outcome — итог сбора для этого взноса. */
export async function pledge(agent: Agent, c: CheckedCampaign, o: { amount: number; chain: ChainRef }): Promise<{ id: HashId; withdraw_until: number; outcome: Promise<PledgeOutcome> }> {
  const cp = c.terms.campaign;
  if (!Number.isSafeInteger(o.amount) || o.amount < cp.min_pledge) throw new Error(`взнос — не меньше ${cp.min_pledge}`);
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const ref = `fund:${c.quote.id}`, salt = hex(randomField());
  const terms = {
    campaign: cp.code, organizer_url: c.url, pledge: { amount: o.amount, salt },
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: cp.target.currency, plan: pledgePlan(c.terms.group, cp.withdraw_until),
      keys: { backer: agent.dealKey(ref), organizer: c.terms.deal_key }, pay_to: { backer: agent.payTo(), organizer: c.terms.pay_to } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { backer: agent.did, organizer: c.organizer }, terms, quotes: [c.quote], urls: { [c.organizer]: c.url } });
  if (!res.ok) throw new Error(`взнос не принят: ${res.refusals.map(x => x.reason).join('; ')}`);
  const id = res.id;
  agent.party!.bind(ref, id);
  let cancelled = false;
  const outcome = new Promise<PledgeOutcome>(resolve => {
    const off = agent.onDeals((e: DealEvent) => {
      if (e.escrow !== id) return;
      if (e.kind === 'fact' && (e.change.fact as { event?: string } | null)?.event === 'cancel') cancelled = true;
      if (e.kind === 'group') { off(); resolve(e.change.outcome === 'reached' ? { result: 'reached' } : { result: 'refunded', reason: 'не набралось' }); }
      else if (e.kind === 'closed' && (e.change.closure as { refunded?: boolean } | null)?.refunded) { off(); resolve({ result: 'refunded', reason: cancelled ? 'отказ до решения' : 'возврат' }); }
    }, { replay: true });
  });
  const f = await agent.deals.fund(id, [{ cap: o.amount, to: c.terms.pay_to }], { min: o.amount, salt });
  if (!f.ok) throw new Error(`взнос не заблокирован: ${f.error}`);
  return { id, withdraw_until: cp.withdraw_until, outcome };
}

/** Передумать до срока отзыва: взнос назад. Позже отказ взнос не вернёт — агент его и не отправляет. */
export async function withdrawPledge(agent: Agent, id: HashId, until: number) {
  if (Date.now() >= until) throw new Error('срок отзыва прошёл');
  return agent.deals.fact(id, 'cancel', {}, 'backer');
}
