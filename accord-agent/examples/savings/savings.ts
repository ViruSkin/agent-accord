// A deposit in a bank at the person's agent (profile savings/v0, ADR 0171): licenses, the interest, the reserves of the bank and of the fund on the
// network, then whether both have stated our promise in full. The money comes back by itself: from the bank with interest, or from the fund.
import { verifyCredentialBundle, type Did, type HashId, type Json, type Quote } from 'accord-core';
import type { DealEvent, ReserveTrust } from '../../../accord-chain/src/index.ts';
import type { Agent } from '../../src/agent.ts';
import { checkReserve, watchPromise } from '../../src/reserve.ts';
import { BANK_CLAIM, FUND_CLAIM, PAYOUT, PROFILE, commitsOf, guaranteedOf, savingsPlan, type BankTerms, type FundTerms } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface Place { did: Did; url: string }
export interface CheckedDeposit { bank: Place; fund: Place; quotes: [Quote, Quote]; terms: BankTerms; guarantee: FundTerms; guaranteed: number; trust: { bank: ReserveTrust; fund: ReserveTrust } }

/** Offers of the bank and of the fund. guaranteed — how much must come back whatever happens to the bank (the whole sum with interest by default). */
export async function quoteDeposit(agent: Agent, bank: Place, fund: Place, o: { amount: number; currency: string; min_rate_bp: number; guaranteed?: number; reserves: { bank: ReserveTrust; fund: ReserveTrust } }): Promise<CheckedDeposit> {
  const [bq, fq] = await Promise.all([agent.deals.requestQuote(bank.did, bank.url, { amount: o.amount }), agent.deals.requestQuote(fund.did, fund.url, { bank: bank.did })]);
  const b = bq.terms as unknown as BankTerms, f = fq.terms as unknown as FundTerms, view = (await agent.trust()).view;
  for (const [who, t, claim] of [[bank.did, b, BANK_CLAIM], [fund.did, f, FUND_CLAIM]] as const) {
    const v = verifyCredentialBundle(t.credential, who, view);
    if (!v.ok || v.claims[claim] !== true) throw new Error(claim === BANK_CLAIM ? 'the bank has no license' : 'this is not a guarantee fund');
  }
  if (b.what !== 'deposit' || b.principal.amount !== o.amount || b.principal.currency !== o.currency) throw new Error('the quote is not for this sum');
  if (b.full < o.amount + Math.floor(o.amount * o.min_rate_bp / 10_000) || b.early < o.amount) throw new Error('the interest is too low');
  if (f.what !== 'guarantee' || f.bank !== bank.did || f.limit.currency !== o.currency) throw new Error('the guarantee is not for this bank');
  if (!Object.values(b.plan).every(x => Number.isSafeInteger(x) && x > 0)) throw new Error('the periods are not acceptable');
  const guaranteed = guaranteedOf(b, f);
  if (guaranteed < (o.guaranteed ?? b.full)) throw new Error(`the fund guarantees only ${guaranteed}`);
  await Promise.all([checkReserve(agent, { owner: bank.did, stake: b.reserve, currency: o.currency, extra: b.full, trust: o.reserves.bank }), checkReserve(agent, { owner: fund.did, stake: f.reserve, currency: o.currency, extra: guaranteed, trust: o.reserves.fund })]);
  return { bank, fund, quotes: [bq, fq], terms: b, guarantee: f, guaranteed, trust: o.reserves };
}

export type Outcome = 'bank' | 'early' | 'fund' | 'not_taken' | 'lost';
/** Give the money. done — who has returned it; tell — a problem with a promise of the bank or of the fund: withdraw while there is time. */
export async function openDeposit(agent: Agent, c: CheckedDeposit, o: { chain: ChainRef; tell?: (who: 'bank' | 'fund', reason: string) => void }): Promise<{ id: HashId; done: Promise<Outcome> }> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const { terms: b, guarantee: f } = c, ref = `savings:${c.quotes[0].id}`;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { saver: agent.did, bank: c.bank.did, fund: c.fund.did }, quotes: c.quotes, urls: { [c.bank.did]: c.bank.url, [c.fund.did]: c.fund.url },
    terms: { payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: b.principal.currency, plan: savingsPlan(b.plan, commitsOf(b, f)),
      keys: { saver: agent.dealKey(ref), bank: b.deal_key, fund: f.deal_key }, pay_to: { saver: agent.payTo(), bank: b.pay_to, fund: f.pay_to } } } as unknown as Json });
  if (!res.ok) throw new Error(`the deposit was not accepted: ${res.refusals.map(x => x.reason).join('; ')}`);
  const id = res.id, stops: (() => void)[] = [];
  agent.party!.bind(ref, id);
  let back: Outcome | null = null, taken = false;
  const watch = (who: 'bank' | 'fund', place: Place, stake: string, amount: number) => watchPromise(agent, { owner: place.did, url: place.url, stake, deal: id, currency: b.principal.currency, trust: c.trust[who] }, () => back || agent.isOver(id) ? null : amount, r => o.tell?.(who, r));
  const done = new Promise<Outcome>(resolve => {
    const off = agent.onDeals((e: DealEvent) => {
      if (e.escrow !== id) return;
      const facts = agent.party!.deal(id)?.facts ?? [], withdrawn = facts.some(x => x.event === 'withdraw' && x.role === 'saver');
      if (!taken && ['taken/bank', 'guaranteed/fund'].every(k => facts.some(x => `${x.event}/${x.role}` === k))) { taken = true; stops.push(watch('bank', c.bank, b.reserve, b.full), watch('fund', c.fund, f.reserve, c.guaranteed)); }
      if (e.kind === 'released' && e.line?.payout === PAYOUT.bank) back = withdrawn && (e.line.opening?.cap ?? 0) < b.full ? 'early' : 'bank';
      if (e.kind === 'released' && e.line?.payout === PAYOUT.fund) back = 'fund';
      if (e.kind === 'closed') { off(); for (const s of stops) s(); resolve(back ?? (taken ? 'lost' : 'not_taken')); }
    }, { replay: true });
  });
  const r = await agent.deals.fund(id, [{ cap: b.principal.amount, to: b.pay_to }]);
  if (!r.ok) throw new Error(`the money was not locked: ${r.error}`);
  return { id, done };
}
/** Take the money back before the term, with the lower interest. */
export async function withdraw(agent: Agent, id: HashId) {
  const r = await agent.deals.fact(id, 'withdraw', {}, 'saver');
  if (!r.ok) throw new Error(r.error ?? 'the network did not accept it');
}
