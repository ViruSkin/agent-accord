// Currency exchange at the client's agent (profile exchange/v0, ADR 0087): pairs are in the catalog, the rate is in the exchanger's quote
// (with a passport and an exchange license). The agent locks its currency as a line to the exchanger; the plan holds a hidden condition on the
// exchanger's deposit (currency and amount to receive), checked by the network: if the deposit meets it, both lines are paid out at once, with no
// action by the client; if not, by the deadline each gets back what they put in.
import { verifyCredentialBundle, type Did, type Json, type Quote, type HashId } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import type { Agent, Hit } from '../../src/agent.ts';
import { PROFILE, FX_CLAIM, PAYOUT, MAX_DEPOSIT_MS, exchangePlan, exchangeCommit, getAmount, type Money, type ExchangeQuoteTerms } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface CheckedExchange { exchanger: Did; url: string; quote: Quote; terms: ExchangeQuoteTerms }
export type ExchangeOutcome = { result: 'exchanged'; got: Money } | { result: 'refunded'; reason: string };

/**
 * A quote for a hit (exchange.pair): an exchanger with an exchange license, the pair and amount as requested, the amount to receive
 * exactly by the quoted rate; min_get — the agent does not exchange for less.
 */
export async function quoteExchange(agent: Agent, hit: Hit, o: { give: Money; get: string; min_get?: number }): Promise<CheckedExchange> {
  if (!hit.url) throw new Error("the exchanger's address is unknown");
  const pair = hit.record.body as unknown as { give: string; get: string; min: number; max: number };
  if (pair.give !== o.give.currency || pair.get !== o.get) throw new Error('the exchanger does not have this pair');
  const quote = await agent.deals.requestQuote(hit.author, hit.url, { give: o.give, get: o.get } as unknown as Json);
  const t = quote.terms as unknown as ExchangeQuoteTerms;
  const v = verifyCredentialBundle(t.credential, hit.author, (await agent.trust()).view);
  if (!v.ok) throw new Error(`exchanger's passport: ${v.errors.join('; ')}`);
  if (v.claims[FX_CLAIM] !== true) throw new Error('the exchanger has no exchange license');
  if (t.give.amount !== o.give.amount || t.give.currency !== o.give.currency || t.get.currency !== o.get) throw new Error('the quote is not for this amount or pair');
  if (t.get.amount !== getAmount(t.give.amount, t.rate_e6)) throw new Error('the amount to receive does not match the rate');
  if (o.min_get !== undefined && t.get.amount < o.min_get) throw new Error(`the exchanger's rate gives ${t.get.amount}, less than ${o.min_get}`);
  if (!(t.plan.deposit_ms > 0 && t.plan.deposit_ms <= MAX_DEPOSIT_MS)) throw new Error("the exchanger's deposit period is too long");
  if (!/^0x[0-9a-f]{64}$/.test(t.salt) || /^0x0+$/.test(t.salt)) throw new Error('the quote lacks the salt of the hidden condition');
  return { exchanger: hit.author, url: hit.url, quote, terms: t };
}

/** The best of several quotes: the most to receive. */
export const bestExchange = (cs: CheckedExchange[]) => cs.reduce<CheckedExchange | null>((b, c) => !b || c.terms.get.amount > b.terms.get.amount ? c : b, null);

/**
 * Exchange: agreement, locking own line to the exchanger. done — the outcome once the deal is closed: exchanged (each has
 * the other currency) or everything back (no deposit meeting the condition by the deadline).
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
  if (!res.ok) throw new Error(`the exchange was not accepted: ${res.refusals.map(x => x.reason).join('; ')}`);
  const id = res.id;
  agent.party!.bind(ref, id);
  let seen: string | null = null;
  const done = new Promise<ExchangeOutcome>(resolve => {
    const off = agent.onDeals((e: DealEvent) => {
      if (e.escrow !== id) return;
      // our own line, to explain the outcome; the network releases it by the hidden condition, not the agent
      // a line of a wrong amount or currency comes as a mismatch: the party does not count it
      if ((e.kind === 'line' || e.kind === 'mismatch') && e.line?.payout === PAYOUT.client && e.line.opening && agent.paysUs(e.line.opening.recipient.owner)) {
        const op = e.line.opening;
        if (op.currency !== t.get.currency || op.cap < t.get.amount) seen = `the exchanger deposited ${op.cap} ${op.currency} instead of ${t.get.amount} ${t.get.currency}`;
      }
      if (e.kind === 'closed') {
        off();
        const refunded = (e.change.closure as { refunded?: boolean } | null)?.refunded;
        resolve(refunded ? { result: 'refunded', reason: seen ?? "the exchanger's deposit did not arrive in time" } : { result: 'exchanged', got: t.get });
      }
    }, { replay: true });
  });
  const f = await agent.deals.fund(id, [{ cap: t.give.amount, to: t.pay_to }]);
  if (!f.ok) throw new Error(`the payment was not locked: ${f.error}`);
  return { id, done };
}
