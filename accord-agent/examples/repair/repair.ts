// Repair of belongings and dry cleaning at the client's agent (profile repair/v0, ADR 0108): a quote with a price limit, the item is handed over
// only once the workshop has locked its value, the person decides on the price after inspection, and on "ready" the agent checks the sum
// at once on the event and disputes it if it is wrong. Collected and satisfied — the workshop is paid at once; silent — after the deadline.
import { arbiterQuoteFee, commonArbiters, request, createEnvelope, HttpChannel, openDispute, type Did, type Json, type Quote, type HashId, type ArbiterFeeCap, type Fact, type MeetingToken, type ProximityLink } from 'accord-core';
import type { DealEvent, LineOpening } from '../../../accord-chain/src/index.ts';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, PAYOUT, MT, DEFAULT_FEE_CAP, repairPlan, drawArbiter, actHash, estimateHash, type Act, type Estimate, type QuoteTerms } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
/** Order for a principal under their power of attorney and from their allowance (ADR 0096, 0097). */
export interface OnBehalf { principal: Did; allowance: string }
export interface ArbiterChoice { trusted: { did: Did; url: string }[]; fee_cap?: ArbiterFeeCap }
export interface Checked {
  workshop: Did; url: string; quote: Quote; terms: QuoteTerms;
  arbiter: { did: Did; url: string; quote: Quote; fee: number }; arbiter_pool: Did[]; arbiter_quotes: Quote[]; arbiter_fee_cap: ArbiterFeeCap;
}
/** The arbiter is drawn by lot from the common ones, by everyone's quotes. */
async function withArbiter(agent: Agent, workshop: { did: Did; url: string }, quote: Quote, choice: ArbiterChoice): Promise<Checked> {
  const t = quote.terms as unknown as QuoteTerms, mine = choice.trusted.map(a => a.did), myCap = choice.fee_cap ?? DEFAULT_FEE_CAP;
  const arbiter_quotes: Quote[] = [];
  for (const d of commonArbiters(t.arbiters, mine)) {
    const a = choice.trusted.find(x => x.did === d)!;
    try { arbiter_quotes.push(await agent.deals.requestArbiterQuote(a.did, a.url, PROFILE, t.limit)); } catch { /* the arbiter did not answer — go on without it */ }
  }
  const fees = new Map(arbiter_quotes.map(q => [q.issuer, arbiterQuoteFee(q)] as const));
  const { pick } = drawArbiter({ lists: [t.arbiters, mine], caps: [t.arbiter_fee_cap, myCap], fees, seed: quote.id });
  if (!pick) throw new Error('no common arbiter has a suitable fee');
  return { workshop: workshop.did, url: workshop.url, quote, terms: t,
    arbiter: { did: pick, url: choice.trusted.find(x => x.did === pick)!.url, quote: arbiter_quotes.find(q => q.issuer === pick)!, fee: fees.get(pick)! }, arbiter_pool: mine, arbiter_quotes, arbiter_fee_cap: myCap };
}
async function conclude(agent: Agent, c: Checked, chain: ChainRef, cap: number, currency: string, extra: Record<string, Json>, onBehalf?: OnBehalf): Promise<HashId> {
  // the value of a lost item goes to whoever owns it
  const mine = onBehalf ? agent.principalPayTo(onBehalf.principal) : agent.payTo();
  if (!mine) throw new Error('the principal\'s address is not known: a power of attorney kit is needed');
  await agent.connectChain({ url: chain.url, chain: chain.chain });
  const ref = `repair:${c.quote.id}`, at = c.arbiter.quote.terms as unknown as { deal_key: Did; pay_to: QuoteTerms['pay_to'] };
  const terms = { ...extra, workshop_url: c.url, arbiter_pool: c.arbiter_pool, arbiter_quotes: c.arbiter_quotes as unknown as Json, arbiter_fee_cap: c.arbiter_fee_cap as unknown as Json, arbiter_url: c.arbiter.url,
    payment: { mode: 'chain-escrow', chain: chain.did, chain_url: chain.url, currency, plan: repairPlan(c.terms.plan),
      keys: { customer: agent.dealKey(ref), workshop: c.terms.deal_key, arbiter: at.deal_key }, pay_to: { customer: mine, workshop: c.terms.pay_to, arbiter: at.pay_to } } } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { customer: agent.did, workshop: c.workshop, arbiter: c.arbiter.did }, terms, quotes: [c.quote, c.arbiter.quote], urls: { [c.workshop]: c.url, [c.arbiter.did]: c.arbiter.url }, ...(onBehalf ? { principals: agent.actingFor(onBehalf.principal, PROFILE, 'customer') } : {}) });
  if (!res.ok) throw new Error(`the workshop did not accept: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = onBehalf ? await agent.payFromAllowance(onBehalf.allowance, res.id, [{ payout: 0, cap, to: c.terms.pay_to }]) : await agent.deals.fund(res.id, [{ cap, to: c.terms.pay_to }]);
  if (!f.ok) throw new Error(`the money was not locked: ${f.error}`);
  return res.id;
}
const termsOf = (agent: Agent, id: HashId) => {
  const o = agent.deals.agreement(id)?.offer;
  if (!o || o.profile !== PROFILE) throw new Error('no such deal');
  return { offer: o, workshop: o.roles.workshop!, url: String((o.terms as Record<string, Json>).workshop_url), terms: o.quotes.find(q => q.issuer === o.roles.workshop)!.terms as unknown as QuoteTerms };
};
async function ask<T>(agent: Agent, id: HashId, type: string): Promise<T> {
  const d = termsOf(agent, id);
  return (await request(new HttpChannel(d.url), agent.keys, createEnvelope(agent.keys, { to: d.workshop, type, body: { agreement: id } }), type)).body as unknown as T;
}
const factOf = (agent: Agent, id: HashId, event: string, role: string) => (agent.party?.deal(id)?.facts ?? []).find(f => f.event === event && f.role === role);

/** Quote: the item, what to do, how much the item is worth (the workshop will lock that much). max — the most the person is ready to pay. */
export async function quoteRepair(agent: Agent, workshop: { did: Did; url: string }, o: { item: string; work: string; value: number; max: number; arbiters: ArbiterChoice }): Promise<Checked> {
  const quote = await agent.deals.requestQuote(workshop.did, workshop.url, { item: o.item, work: o.work, value: o.value });
  const t = quote.terms as unknown as QuoteTerms;
  if (t.item !== o.item || t.work !== o.work || t.value.amount !== o.value) throw new Error('the quote is not for our item or its value');
  if (t.value.currency !== t.limit.currency || t.inspection.currency !== t.limit.currency || t.inspection.amount > t.limit.amount) throw new Error('quote: amounts');
  if (t.limit.amount > o.max) throw new Error(`the limit ${t.limit.amount} is more than the person is ready to pay`);
  return withArbiter(agent, workshop, quote, o.arbiters);
}
/** Contract: the price limit goes into network escrow. It is too early to hand the item over: first the workshop puts up its deposit. */
export const orderRepair = (agent: Agent, c: Checked, o: { chain: ChainRef; onBehalf?: OnBehalf }) => conclude(agent, c, o.chain, c.terms.limit.amount, c.terms.limit.currency, { item: c.terms.item, work: c.terms.work }, o.onBehalf);

/** The act the workshop proposes to sign now, and the act of the handover, if it has taken place. */
export async function fetchActs(agent: Agent, id: HashId) {
  const r = await ask<{ pending: Act | null; handover: Act | null; deposit?: LineOpening | null }>(agent, id, MT.act);
  // the deposit is opened to the item's owner; a representative gets the opening from the workshop and checks it against the network
  if (r.deposit) agent.party?.learnOpening(id, r.deposit);
  return r;
}
/** The workshop has locked the value of the item, to us, in full. */
export const isCovered = (agent: Agent, id: HashId) => {
  const { terms, offer } = termsOf(agent, id), to = (offer.terms as unknown as { payment: { pay_to: Record<string, QuoteTerms['pay_to']> } }).payment.pay_to.customer!;
  return (agent.party?.deal(id)?.lines ?? []).some(l => l?.payout === PAYOUT.value && l.funder === 'workshop' && l.opening?.recipient.owner === to.owner && l.opening.cap >= terms.value.amount && l.opening.currency === terms.value.currency);
};
/**
 * A meeting for an act: hand the item over (handover) or collect it (return). The person looks at the act — photos and defects — and decides (look);
 * the device confirms only that act. We do not hand over the item without the workshop's deposit.
 */
export async function meetWorkshop(agent: Agent, id: HashId, kind: Act['kind'], look: (act: Act, handover: Act | null) => boolean | Promise<boolean>, link: ProximityLink): Promise<MeetingToken | null> {
  const { pending: act, handover } = await fetchActs(agent, id);
  if (kind === 'handover' && !isCovered(agent, id)) throw new Error('the workshop has not put up a deposit for the item yet: we do not hand it over');
  if (!act || act.kind !== kind || act.item !== termsOf(agent, id).terms.item) throw new Error('wrong act');
  if (!await look(act, handover)) throw new Error('the person does not agree with the act');
  const h = actHash(act);
  return agent.answerMeeting(link, q => q.escrow === id && q.peerRole === 'workshop' && q.about === h);
}
/** Estimate after inspection: the one whose digest the workshop signed in the network, and not above the limit. */
export async function fetchEstimate(agent: Agent, id: HashId): Promise<Estimate> {
  const { estimate: e } = await ask<{ estimate: Estimate | null }>(agent, id, MT.estimate);
  if (!e || (factOf(agent, id, 'estimate', 'workshop')?.data as { about?: unknown } | null)?.about !== estimateHash(e)) throw new Error('the estimate is not the one in the network');
  if (!Number.isSafeInteger(e.price) || e.price < 0 || e.price > termsOf(agent, id).terms.limit.amount) throw new Error('the estimate is above the limit');
  return e;
}
/** The person's decision on the estimate: yes — the work is done at this price, no — the item comes back for the inspection fee. */
export async function decide(agent: Agent, id: HashId, e: Estimate, ok: boolean) {
  const r = await agent.deals.fact(id, 'decided', { about: estimateHash(e), ok });
  if (!r.ok) throw new Error(r.error ?? 'the network did not accept the decision');
}
/** How much we owe: the agreed price, or without agreement only the inspection. */
export async function owed(agent: Agent, id: HashId): Promise<number> {
  const d = factOf(agent, id, 'decided', 'customer')?.data as { ok?: unknown } | undefined;
  return d?.ok === true ? (await fetchEstimate(agent, id)).price : termsOf(agent, id).terms.inspection.amount;
}
/** The item is home and all is well: the workshop is paid at once and its deposit is released. */
export async function acceptRepair(agent: Agent, id: HashId) {
  const r = await agent.deals.fact(id, 'accepted', {});
  if (!r.ok) throw new Error(r.error ?? 'the network did not accept it');
}

/** A dispute goes to the arbiter: the disputed fact stops the payouts, the deposit is the arbiter fee (the loser pays), and a statement. */
export async function disputeRepair(agent: Agent, id: HashId, reason: string) {
  const { offer } = termsOf(agent, id), t = offer.terms as Record<string, Json>, arb = offer.roles.arbiter!;
  const q = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === arb)!;
  const f = await agent.deals.fact(id, 'disputed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'the network did not accept the dispute');
  const d = await agent.deals.deposit(id, [{ payout: PAYOUT.arbiter, cap: arbiterQuoteFee(q), to: (t.payment as unknown as { pay_to: Record<string, QuoteTerms['pay_to']> }).pay_to.arbiter! }], 'customer');
  if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
  return openDispute(new HttpChannel(String(t.arbiter_url)), agent.keys, arb, id, reason);
}

export type RepairNotice = { id: HashId; kind: 'estimate' | 'ready' | 'overcharge' | 'lost'; reason: string };
/**
 * Watch orders by network events: an estimate goes to the person; on "ready" the sum is checked at that very moment and, if wrong, disputed at once
 * (without a dispute it would go to the workshop; dispute — how, if not with own money); the item's value came to us — the item is lost.
 */
export function watchRepairs(agent: Agent, tell: (n: RepairNotice) => void, dispute: (id: HashId, reason: string) => Promise<unknown> = (id, reason) => disputeRepair(agent, id, reason)): () => void {
  return agent.party!.on((e: DealEvent) => {
    const id = e.escrow as HashId;
    if (agent.deals.agreement(id)?.offer.profile !== PROFILE) return;
    if (e.kind === 'released' && e.line?.payout === PAYOUT.value && !factOf(agent, id, 'ruling', 'arbiter')) tell({ id, kind: 'lost', reason: 'the item was not returned in time: its value goes to you' });
    const f = e.kind === 'fact' ? e.change.fact as unknown as Fact : null;
    if (!f || !e.first || f.role !== 'workshop') return;
    if (f.event === 'estimate') tell({ id, kind: 'estimate', reason: 'the workshop named a price after inspection' });
    if (f.event === 'ready') {
      const cm = String((f.data as { price?: unknown }).price), got = agent.party!.amount(cm)?.value;
      const wrong = (reason: string) => dispute(id, reason).then(() => tell({ id, kind: 'overcharge', reason }), err => tell({ id, kind: 'overcharge', reason: `${reason}; the dispute was not opened: ${(err as Error).message}` }));
      owed(agent, id).then(want => got === want ? tell({ id, kind: 'ready', reason: 'ready to be collected' }) : wrong(`the workshop named ${got ?? 'an amount hidden from us'}, agreed ${want}`), err => wrong((err as Error).message));
    }
  });
}
