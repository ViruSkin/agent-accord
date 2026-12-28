// Transfer of title at the buyer's agent (profile property/v0, ADR 0078): the seller's quote with a title document,
// a fresh registry statement (in the registry's quote): the owner is the same, the document is in force, there are no encumbrances; the full price is
// the price, the duty and the fee; the arbiter is drawn by lot. In a purchase everything is in escrow, and the money leaves on the registry's fact. The handover is
// a meeting only for an act for this property (ADR 0076). The agent collects the new title document itself.
import { arbiterQuoteFee, seal, verifyWarrant, commonArbiters, openDispute, HttpChannel, selectDisclosures, verifyCredentialBundle, documentDigest,
  type Did, type Json, type Quote, type HashId, type ArbiterFeeCap, type MeetingToken, type ProximityLink, type HeldDocument } from 'accord-core';
import type { Agent, Hit } from '../../src/agent.ts';
import { PROFILE, TITLE_TYPE, REGISTRY_CLAIM, LINE, DEFAULT_FEE_CAP, salePlan, sellerPart, extraLines, scheduleOk, foreclosureSalePlan, debtDue, FLINE, FORECLOSE, type ForeclosureQuoteTerms, timingOf, timingOk, earnestOk, checkTitle, drawArbiter, actHash,
  type Act, type Money, type SellerQuoteTerms, type RegistryQuoteTerms, type LenderQuoteTerms, type CreditQuoteTerms } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface ArbiterChoice { trusted: { did: Did; url: string }[]; fee_cap?: ArbiterFeeCap }
export interface CheckedSale {
  seller: Did; url: string; quote: Quote; terms: SellerQuoteTerms;
  registry: { did: Did; url: string; quote: Quote; terms: RegistryQuoteTerms };
  /** The property is pledged: the bank and the payoff amount from the price (ADR 0080). */
  lender?: { did: Did; url: string; quote: Quote; terms: LenderQuoteTerms };
  /** Purchase on credit: the buyer's bank and the loan amount (ADR 0081). */
  credit?: { did: Did; url: string; quote: Quote; terms: CreditQuoteTerms };
  /** Full price: the price to the seller, the duty, the registry fee (of which the bank pays the credit part for the buyer). */
  total: Money;
  arbiter: { did: Did; url: string; quote: Quote; fee: number }; arbiter_pool: Did[]; arbiter_quotes: Quote[]; arbiter_fee_cap: ArbiterFeeCap;
}

/**
 * A quote for a listing (property.listing): the seller's title document is signed by the registry; the registry statement is
 * fresh — the owner is the same key, the document is the same (not revoked or replaced), there are no encumbrances; the price is as in the listing.
 */
export async function quoteProperty(agent: Agent, hit: Hit, o: { arbiters: ArbiterChoice; preliminary?: boolean; credit?: { bank: Did; url: string; amount: number }; installments?: number }): Promise<CheckedSale> {
  if (o.installments !== undefined && (o.credit || o.preliminary)) throw new Error('installments combined with credit or earnest money are not supported yet');
  if (o.credit && o.preliminary) throw new Error('credit and earnest money in one deal are not supported yet');
  if (!hit.url) throw new Error("the seller's address is unknown");
  const card = hit.record.body as unknown as { property: string; price: Money };
  const quote = await agent.deals.requestQuote(hit.author, hit.url, { property: card.property, ...(o.preliminary ? { preliminary: true } : {}), ...(o.installments !== undefined ? { installments: o.installments } : {}) });
  const t = quote.terms as unknown as SellerQuoteTerms;
  if (t.property !== card.property) throw new Error('the quote is not for this property');
  if (!!o.preliminary !== !!t.earnest || !earnestOk(t)) throw new Error(o.preliminary ? 'the seller did not offer a preliminary agreement with clear earnest money' : 'earnest money was not requested');
  if (t.price.amount !== card.price.amount || t.price.currency !== card.price.currency) throw new Error('the price is not as in the listing');
  const view = (await agent.trust()).view;
  const sv = verifyCredentialBundle(t.credential, hit.author, view);
  if (!sv.ok) throw new Error(`seller's passport: ${sv.errors.join('; ')}`);
  const title = checkTitle(t.title, { seller: hit.author, property: t.property, view });
  if (!title.ok) throw new Error(`title document: ${title.errors.join('; ')}`);
  if (title.registry !== t.registry.did) throw new Error('the proposed registry is not the one that issued the document');
  // the statement comes directly from the registry, now
  const rq = await agent.deals.requestQuote(t.registry.did, t.registry.url, { property: t.property, price: t.price } as unknown as Json);
  const rt = rq.terms as unknown as RegistryQuoteTerms;
  const rv = verifyCredentialBundle(rt.credential, t.registry.did, view);
  if (!rv.ok || rv.claims[REGISTRY_CLAIM] !== true) throw new Error('the registry is not a title registry');
  const st = rt.statement;
  if (st.property !== t.property) throw new Error('the statement is for another property');
  if (st.owner !== hit.author) throw new Error('according to the registry, the seller is not the owner');
  if (st.title !== title.digest) throw new Error("the seller's document is no longer in force: the registry has a different one");
  // a pledge to the seller's bank is not an obstacle: the debt is paid off from the price and the pledge is lifted at registration (ADR 0080)
  const lend = t.payoff;
  const blocking = st.encumbrances.filter(e => !(lend && e.kind === 'pledge' && e.by === lend.lender));
  if (blocking.length) throw new Error(`encumbrance: ${blocking.map(e => `${e.kind} — ${e.note}`).join('; ')}`);
  let lender: CheckedSale['lender'];
  if (lend) {
    if (!st.encumbrances.some(e => e.kind === 'pledge' && e.by === lend.lender)) throw new Error('the statement has no pledge to the bank whose debt the seller asks to pay off');
    const lq = await agent.deals.requestQuote(lend.lender, lend.url, { property: t.property, seller_quote: quote } as unknown as Json);
    const lt = lq.terms as unknown as LenderQuoteTerms;
    const lv = verifyCredentialBundle(lt.credential, lend.lender, view);
    if (!lv.ok || lv.claims.organization !== true) throw new Error('the lender is not a verified organization');
    if (lt.property !== t.property || lt.borrower !== hit.author || lt.payoff.currency !== t.price.currency) throw new Error("the bank's quote is not for this credit");
    if (sellerPart(t, lt.payoff.amount) <= 0) throw new Error("the seller's debt exceeds the price and cannot be paid off from it");
    lender = { did: lend.lender, url: lend.url, quote: lq, terms: lt };
  }
  let credit: CheckedSale['credit'];
  if (o.credit) {
    const cq = await agent.deals.requestQuote(o.credit.bank, o.credit.url, { credit: { property: t.property, amount: o.credit.amount }, seller_quote: quote, registry_quote: rq } as unknown as Json);
    const ct = cq.terms as unknown as CreditQuoteTerms;
    const cv = verifyCredentialBundle(ct.credential, o.credit.bank, view);
    if (!cv.ok || cv.claims.organization !== true) throw new Error('the bank is not a verified organization');
    if (ct.property !== t.property || ct.borrower !== agent.did || ct.amount.amount !== o.credit.amount || ct.amount.currency !== t.price.currency) throw new Error("the bank's credit is not the one requested");
    if (!scheduleOk(ct.schedule, ct.amount.amount)) throw new Error('the repayment schedule does not match the credit amount');
    credit = { did: o.credit.bank, url: o.credit.url, quote: cq, terms: ct };
  }
  // seller installments: the amount is the one requested, the schedule adds up
  if ((o.installments ?? null) !== (t.installments?.amount.amount ?? null) || (t.installments && (t.installments.amount.currency !== t.price.currency || !scheduleOk(t.installments.schedule, t.installments.amount.amount)))) throw new Error('the seller installments are not the ones requested');
  if (sellerPart(t, lender?.terms.payoff.amount ?? 0, (credit?.terms.amount.amount ?? 0) + (t.installments?.amount.amount ?? 0)) <= 0) throw new Error("the buyer's own part of the price must be greater than zero");
  if (rt.price.amount !== t.price.amount || rt.fee.currency !== t.price.currency || rt.duty.currency !== t.price.currency) throw new Error('the duty was calculated from a different price');
  const timing = timingOf(t, rt);
  if (!timingOk(timing)) throw new Error('the handover deadline must be after the registration deadline');
  const mine = o.arbiters.trusted.map(a => a.did), myCap = o.arbiters.fee_cap ?? DEFAULT_FEE_CAP;
  const arbiter_quotes: Quote[] = [], refused: string[] = [];
  for (const d of commonArbiters(t.arbiters, mine)) {
    const a = o.arbiters.trusted.find(x => x.did === d)!;
    try { arbiter_quotes.push(await agent.deals.requestArbiterQuote(a.did, a.url, PROFILE, t.price)); } catch (e) { refused.push((e as Error).message); }   // unavailable or refused
  }
  const fees = new Map(arbiter_quotes.map(q => [q.issuer, arbiterQuoteFee(q)] as const));
  const { pick } = drawArbiter({ lists: [t.arbiters, mine], caps: [t.arbiter_fee_cap, myCap], fees, seed: quote.id });
  if (!pick) throw new Error(`no common arbiter has a suitable fee: there is no deal without an arbiter${refused.length ? ` (arbiter refusal: ${refused.join('; ')})` : ''}`);
  return { seller: hit.author, url: hit.url, quote, terms: t, registry: { did: t.registry.did, url: t.registry.url, quote: rq, terms: rt }, ...(lender ? { lender } : {}), ...(credit ? { credit } : {}),
    total: { amount: t.price.amount + rt.duty.amount + rt.fee.amount, currency: t.price.currency },
    arbiter: { did: pick, url: o.arbiters.trusted.find(x => x.did === pick)!.url, quote: arbiter_quotes.find(q => q.issuer === pick)!, fee: fees.get(pick)! },
    arbiter_pool: mine, arbiter_quotes, arbiter_fee_cap: myCap };
}

/** Buy: the passport fields for the record are sealed to the registry; the price, the duty and the fee are in escrow until registration. */
export async function buyProperty(agent: Agent, c: CheckedSale, o: { chain: ChainRef }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const cred = agent.credentialState();
  if (!cred?.credential || !cred.disclosures) throw new Error('the buyer has no passport');
  const ref = `property:${c.quote.id}`;
  const at = c.arbiter.quote.terms as unknown as { deal_key: Did; pay_to: SellerQuoteTerms['pay_to'] };
  const rt = c.registry.terms;
  const terms = {
    property: c.terms.property, seller_url: c.url, registry_url: c.registry.url, ...(c.credit ? { creditor_url: c.credit.url } : {}),
    buyer_credential: await seal({ credential: cred.credential, disclosures: selectDisclosures(cred.disclosures, rt.requires.fields) } as unknown as Json, [c.registry.did]),
    arbiter_pool: c.arbiter_pool, arbiter_quotes: c.arbiter_quotes as unknown as Json, arbiter_fee_cap: c.arbiter_fee_cap as unknown as Json, arbiter_url: c.arbiter.url,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: c.total.currency, plan: salePlan(c.terms, rt, !!c.credit),
      keys: { buyer: agent.dealKey(ref), seller: c.terms.deal_key, registry: rt.deal_key, arbiter: at.deal_key, ...(c.lender ? { lender: c.lender.terms.deal_key } : {}), ...(c.credit ? { creditor: c.credit.terms.deal_key } : {}) },
      pay_to: { buyer: agent.payTo(), seller: c.terms.pay_to, registry: rt.pay_to, arbiter: at.pay_to, ...(c.lender ? { lender: c.lender.terms.pay_to } : {}), ...(c.credit ? { creditor: c.credit.terms.pay_to } : {}) } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { buyer: agent.did, seller: c.seller, registry: c.registry.did, arbiter: c.arbiter.did, ...(c.lender ? { lender: c.lender.did } : {}), ...(c.credit ? { creditor: c.credit.did } : {}) }, terms,
    quotes: [c.quote, c.registry.quote, ...(c.lender ? [c.lender.quote] : []), ...(c.credit ? [c.credit.quote] : []), c.arbiter.quote],
    urls: { [c.seller]: c.url, [c.registry.did]: c.registry.url, [c.arbiter.did]: c.arbiter.url, ...(c.lender ? { [c.lender.did]: c.lender.url } : {}), ...(c.credit ? { [c.credit.did]: c.credit.url } : {}) } });
  if (!res.ok) throw new Error(`the deal did not come together: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  // preliminary agreement — only the earnest money now; otherwise the price, the fee and the duty
  const f = await agent.deals.fund(res.id, c.terms.earnest ? [{ cap: c.terms.earnest.amount, to: c.terms.pay_to }] : restLines(c.terms, rt, c.lender?.terms, (c.credit?.terms.amount.amount ?? 0) + (c.terms.installments?.amount.amount ?? 0)));
  if (!f.ok) throw new Error(`the payment was not locked: ${f.error}`);
  return res.id;
}
/** The price to the seller (without the payoff and the earnest money), the fee, the duty; with a pledge, the payoff to the bank. */
const restLines = (s: SellerQuoteTerms, r: RegistryQuoteTerms, l?: LenderQuoteTerms, loan = 0) => [
  { payout: LINE.price, cap: sellerPart(s, l?.payoff.amount, loan), to: s.pay_to }, { payout: LINE.fee, cap: r.fee.amount, to: r.pay_to }, { payout: LINE.duty, cap: r.duty.amount, to: r.pay_to },
  ...(l ? [{ payout: LINE.payoff, cap: l.payoff.amount, to: l.pay_to }] : [])];

/** Preliminary agreement: pay the balance (the price without the earnest money, the fee, the duty) by the deadline from the quote. */
export async function payRest(agent: Agent, id: HashId) {
  const { offer } = sale(agent, id);
  const s = offer.quotes.find(q => q.issuer === offer.roles.seller)!.terms as unknown as SellerQuoteTerms;
  const r = offer.quotes.find(q => q.issuer === offer.roles.registry)!.terms as unknown as RegistryQuoteTerms;
  if (!s.earnest) throw new Error('this is not a preliminary agreement');
  const l = offer.roles.lender ? offer.quotes.find(q => q.issuer === offer.roles.lender)!.terms as unknown as LenderQuoteTerms : undefined;
  const d = await agent.deals.deposit(id, restLines(s, r, l), 'buyer');
  if (!d.ok) throw new Error(`the balance was not paid in: ${d.error}`);
}
/** Withdraw from a preliminary agreement before paying the balance: the earnest money stays with the seller. */
export async function withdrawSale(agent: Agent, id: HashId, reason: string) {
  const r = await agent.deals.fact(id, 'withdraw', { reason });
  if (!r.ok) throw new Error(r.error ?? 'the network did not accept it');
}

const sale = (agent: Agent, id: HashId) => {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('no such deal');
  const t = a.offer.terms as Record<string, Json>;
  return { offer: a.offer, property: String(t.property), registry: a.offer.roles.registry!, registryUrl: String(t.registry_url) };
};

/** Handover: the buyer's device confirms the meeting only for an act for this property. null — refusal. */
export async function signHandover(agent: Agent, id: HashId, act: Act, link: ProximityLink): Promise<MeetingToken | null> {
  if (act.property !== sale(agent, id).property) throw new Error(`the act names the property "${act.property}", but we are buying another one`);
  const h = actHash(act);
  return agent.answerMeeting(link, q => q.escrow === id && q.peerRole === 'seller' && q.about === h);
}

/** Digest of the new document from the registry's fact (null — not recorded yet). */
export const registeredDigest = (agent: Agent, id: HashId): string | null =>
  ((agent.party?.deal(id)?.facts ?? []).find(x => x.event === 'registered' && x.role === 'registry')?.data as { about?: string } | undefined)?.about ?? null;

/** Collect the new title document: it must match the digest in the network. */
export async function collectTitle(agent: Agent, id: HashId): Promise<HeldDocument> {
  const digest = registeredDigest(agent, id);
  if (!digest) throw new Error('the transfer has not been recorded yet');
  const s = sale(agent, id);
  await agent.fetchDocuments(s.registry, s.registryUrl);
  const h = agent.documents.list(TITLE_TYPE).find(x => documentDigest(x.document) === digest);
  if (!h) throw new Error('the registry did not hand over the document whose digest is recorded in the network');
  return h;
}

/** A dispute goes to the arbiter: the arbiter fee as a deposit, a statement. */
export async function disputeSale(agent: Agent, id: HashId, reason: string) {
  const { offer } = sale(agent, id);
  const t = offer.terms as Record<string, Json>, arb = offer.roles.arbiter!;
  const q = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === arb)!;
  const pay = t.payment as unknown as { pay_to: Record<string, SellerQuoteTerms['pay_to']> };
  const f = await agent.deals.fact(id, 'disputed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'the network did not accept the dispute');
  const d = await agent.deals.deposit(id, [{ payout: LINE.arbiter, cap: arbiterQuoteFee(q), to: pay.pay_to.arbiter! }], 'buyer');
  if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
  return openDispute(new HttpChannel(String(t.arbiter_url)), agent.keys, arb, id, reason);
}

// ---------- purchase at a foreclosure sale (ADR 0083) ----------

export interface CheckedForeclosure { bank: Did; url: string; quote: Quote; terms: ForeclosureQuoteTerms; registry: { did: Did; url: string; quote: Quote; terms: RegistryQuoteTerms }; total: Money }

/**
 * A quote from a bank that sells pledged property under a court warrant: the warrant is signed by the court and orders foreclosure on this property in favour of
 * the bank; the registry statement is fresh — the owner is the one named by the bank, the only encumbrances are this bank's pledge and foreclosure.
 * The deal has no arbiter: it is a sale under a warrant, disputes are with the court.
 */
export async function quoteForeclosure(agent: Agent, o: { bank: Did; url: string; property: string; courts: Did[]; credit?: number }): Promise<CheckedForeclosure> {
  const quote = await agent.deals.requestQuote(o.bank, o.url, { foreclosure: o.property } as unknown as Json);
  const t = quote.terms as unknown as ForeclosureQuoteTerms;
  if (t.property !== o.property) throw new Error('the quote is not for this property');
  const w = verifyWarrant(t.warrant);
  if (!w.ok) throw new Error(`warrant: ${w.errors.join('; ')}`);
  if (!o.courts.includes(w.warrant.issuer) || w.warrant.to !== t.registry.did || w.warrant.scope.order?.action !== FORECLOSE || w.warrant.scope.order.object !== o.property || w.warrant.scope.order.for !== o.bank) throw new Error('the warrant is not for foreclosure on this property in favour of the bank');
  const view = (await agent.trust()).view;
  const rq = await agent.deals.requestQuote(t.registry.did, t.registry.url, { property: t.property, price: t.price } as unknown as Json);
  const rt = rq.terms as unknown as RegistryQuoteTerms;
  const rv = verifyCredentialBundle(rt.credential, t.registry.did, view);
  if (!rv.ok || rv.claims[REGISTRY_CLAIM] !== true) throw new Error('the registry is not a title registry');
  const st = rt.statement;
  if (st.property !== t.property || st.owner !== t.owner) throw new Error('according to the registry, the owner is someone else');
  if (!st.encumbrances.some(e => e.kind === 'foreclosure' && e.by === o.bank)) throw new Error('the registry has no foreclosure by the bank');
  const other = st.encumbrances.filter(e => e.by !== o.bank);
  if (other.length) throw new Error(`encumbrance: ${other.map(e => `${e.kind} — ${e.note}`).join('; ')}`);
  if (t.debt.amount >= t.price.amount || rt.price.amount !== t.price.amount) throw new Error('the price or the debt does not add up');
  // the auction's bid deposit: exactly ours is credited, no more than the debt
  if ((t.credit?.amount ?? 0) !== (o.credit ?? 0) || (t.credit && (t.credit.currency !== t.price.currency || t.credit.amount > t.debt.amount))) throw new Error('the credited bid deposit is wrong');
  return { bank: o.bank, url: o.url, quote, terms: t, registry: { did: t.registry.did, url: t.registry.url, quote: rq, terms: rt },
    total: { amount: t.price.amount - (t.credit?.amount ?? 0) + rt.fee.amount + rt.duty.amount, currency: t.price.currency } };
}

/** Buy: at opening, the registry fee; the debt to the bank, the remainder to the owner and the duty go in one deposit (the network will prove the amount). */
export async function buyForeclosure(agent: Agent, c: CheckedForeclosure, o: { chain: ChainRef }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const cred = agent.credentialState();
  if (!cred?.credential || !cred.disclosures) throw new Error('the buyer has no passport');
  const ref = `foreclosure:${c.quote.id}`, rt = c.registry.terms, t = c.terms;
  const terms = {
    property: t.property, seller_url: c.url, registry_url: c.registry.url,
    buyer_credential: await seal({ credential: cred.credential, disclosures: selectDisclosures(cred.disclosures, rt.requires.fields) } as unknown as Json, [c.registry.did]),
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: c.total.currency, plan: foreclosureSalePlan(t, rt),
      // the owner is not a party to the agreement, but their key is in the deal: they see it and collect the remainder
      keys: { buyer: agent.dealKey(ref), seller: t.deal_key, registry: rt.deal_key, owner: t.owner },
      pay_to: { buyer: agent.payTo(), seller: t.pay_to, registry: rt.pay_to, owner: t.owner_pay_to } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { buyer: agent.did, seller: c.bank, registry: c.registry.did }, terms,
    quotes: [c.quote, c.registry.quote], urls: { [c.bank]: c.url, [c.registry.did]: c.registry.url } });
  if (!res.ok) throw new Error(`the deal did not come together: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: rt.fee.amount, to: rt.pay_to }]);
  if (!f.ok) throw new Error(`the fee was not locked: ${f.error}`);
  const d = await agent.deals.deposit(res.id, [
    { payout: FLINE.debt, cap: debtDue(t), to: t.pay_to }, { payout: FLINE.surplus, cap: t.price.amount - t.debt.amount, to: t.owner_pay_to },
    { payout: FLINE.duty, cap: rt.duty.amount, to: rt.pay_to }], 'buyer');
  if (!d.ok) throw new Error(`the payment was not paid in: ${d.error}`);
  return res.id;
}
