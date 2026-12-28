// Renting a motorbike or a car at the renter's agent (profile rental/v0, ADR 0013): search, a quote with a check of the vehicle's
// passport, an arbiter drawn by lot, a booking with a deposit, signing the handover and return acts by a meeting over the near channel (ADR 0026), a dispute.
import { arbiterQuoteFee, unseal, seal, commonArbiters, openDispute, HttpChannel, selectDisclosures, type Did, type Json, type Quote, type HashId } from 'accord-core';
import type { Agent, Hit } from '../../src/agent.ts';
import { PROFILE, PAYOUT, DEFAULT_FEE_CAP, rentalPlan, checkUnit, drawArbiter, arbiterSeed, actHash, returnAmounts,
  type Act, type OwnerQuoteTerms, type PricePart, type Money } from './profile.ts';
import type { ArbiterFeeCap, MeetingToken, ProximityLink } from 'accord-core';
import { sumOpens } from '../../../accord-chain/src/index.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface ArbiterChoice { trusted: { did: Did; url: string }[]; fee_cap?: ArbiterFeeCap }
export interface CheckedRental {
  owner: Did; url: string; quote: Quote; terms: OwnerQuoteTerms; price: PricePart; unit: Record<string, Json>; unit_anchor: string;
  arbiter: { did: Did; url: string; quote: Quote; fee: number }; arbiter_pool: Did[]; arbiter_quotes: Quote[]; arbiter_fee_cap: ArbiterFeeCap;
}

/** A quote for a hit (rental.vehicle): dates, price, deposit, the vehicle's passport; the arbiter is drawn by lot from the common ones. */
export async function quoteRental(agent: Agent, hit: Hit, o: { from: Date; days: number; arbiters: ArbiterChoice }): Promise<CheckedRental> {
  if (!hit.url) throw new Error("the owner's address is unknown");
  const plate = (hit.record.body as { plate: string }).plate;
  const quote = await agent.deals.requestQuote(hit.author, hit.url, { plate, from: o.from.toISOString(), days: o.days });
  const t = quote.terms as unknown as OwnerQuoteTerms;
  const view = (await agent.trust()).view;
  const u = checkUnit(t.unit, { owner: hit.author, view });
  if (!u.ok) throw new Error(`the vehicle failed verification: ${u.errors.join('; ')}`);
  if (u.claims.plate !== plate) throw new Error('the passport is for another vehicle');
  const price = await unseal(t.price as never, agent.keys) as unknown as PricePart;
  if (price.total.amount !== price.per_day.amount * t.days) throw new Error('the total does not equal the price of the days');
  const mine = o.arbiters.trusted.map(a => a.did), myCap = o.arbiters.fee_cap ?? DEFAULT_FEE_CAP;
  const arbiter_quotes: Quote[] = [];
  for (const d of commonArbiters(t.arbiters, mine)) {
    const a = o.arbiters.trusted.find(x => x.did === d)!;
    try { arbiter_quotes.push(await agent.deals.requestArbiterQuote(a.did, a.url, PROFILE, price.total)); } catch { /* */ }
  }
  const fees = new Map(arbiter_quotes.map(q => [q.issuer, arbiterQuoteFee(q)] as const));
  const { pick } = drawArbiter({ lists: [t.arbiters, mine], caps: [t.arbiter_fee_cap, myCap], fees, seed: arbiterSeed(t.plate, quote.id) });
  if (!pick) throw new Error('no common arbiter has a suitable fee: a rental is impossible without an arbiter');
  return { owner: hit.author, url: hit.url, quote, terms: t, price, unit: u.claims, unit_anchor: u.anchor,
    arbiter: { did: pick, url: o.arbiters.trusted.find(x => x.did === pick)!.url, quote: arbiter_quotes.find(q => q.issuer === pick)!, fee: fees.get(pick)! },
    arbiter_pool: mine, arbiter_quotes, arbiter_fee_cap: myCap };
}

/** Booking: the renter's passport (license, anchor) only for the owner; the payment for the days and the deposit in network escrow. */
export async function bookRental(agent: Agent, r: CheckedRental, o: { chain: ChainRef }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const c = agent.credentialState();
  if (!c?.credential || !c.disclosures) throw new Error('the renter has no passport');
  const ref = `rental:${r.quote.id}`;
  const me = agent.dealKey(ref);
  const at = r.arbiter.quote.terms as unknown as { deal_key: Did; pay_to: OwnerQuoteTerms['pay_to'] };
  const terms = {
    plate: r.terms.plate, from: r.terms.from, days: r.terms.days, owner_url: r.url,
    renter_credential: await seal({ credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['human', 'anchor', 'license_a', 'license_b']) } as unknown as Json, [r.owner]),
    price: await seal(r.price as unknown as Json, [agent.did, r.owner]),
    arbiter_pool: r.arbiter_pool, arbiter_quotes: r.arbiter_quotes as unknown as Json, arbiter_fee_cap: r.arbiter_fee_cap as unknown as Json, arbiter_url: r.arbiter.url,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: r.price.total.currency, plan: rentalPlan(r.terms.plan),
      keys: { renter: me, owner: r.terms.deal_key, arbiter: at.deal_key }, pay_to: { renter: agent.payTo(), owner: r.terms.pay_to, arbiter: at.pay_to } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { renter: agent.did, owner: r.owner, arbiter: r.arbiter.did }, terms,
    quotes: [r.quote, r.arbiter.quote], urls: { [r.owner]: r.url, [r.arbiter.did]: r.arbiter.url } });
  if (!res.ok) throw new Error(`the owner did not accept: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: r.price.total.amount, to: r.terms.pay_to }]);
  if (!f.ok) throw new Error(`the payment was not locked: ${f.error}`);
  const d = await agent.deals.deposit(res.id, [{ payout: PAYOUT.deposit, cap: r.price.deposit.amount, to: r.terms.pay_to }], 'renter');
  if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
  return res.id;
}

/** Check the handover act before signing: an act for this vehicle. */
export function checkHandover(act: Act, r: CheckedRental) {
  if (act.kind !== 'handover' || act.plate !== r.terms.plate) throw new Error('this is not the handover act of this vehicle');
}
/** Check the return act before signing: the agent itself recalculates the days, the charge and the surcharge, and does not sign a wrong act. */
export function checkReturn(act: Act, handover: Act, r: CheckedRental) {
  if (act.kind !== 'return' || act.plate !== r.terms.plate) throw new Error('this is not the return act of this vehicle');
  const want = returnAmounts({ handed_at: handover.at, returned_at: act.at, days: r.terms.days, per_day: r.price.per_day.amount, day_ms: r.terms.plan.day_ms });
  if (act.days_used !== want.days_used || act.rent !== want.rent || act.overtime !== want.overtime)
    throw new Error(`the act has wrong amounts: ${act.days_used} days, charge ${act.rent}, surcharge ${act.overtime}; should be ${want.days_used}, ${want.rent}, ${want.overtime}`);
  // hashes go to the network: they must open to these same amounts
  if (!sumOpens(act.sums?.rent, want.rent) || !sumOpens(act.sums?.overtime, want.overtime)) throw new Error('the amounts going to the network are not the ones in the act');
}
/**
 * The meeting at handover (near channel, ADR 0026): the person has looked at the photos and agrees, and the device confirms the meeting
 * only for this act. An owner with a different act gets no confirmation. null — refusal.
 */
export async function signHandover(agent: Agent, id: HashId, act: Act, r: CheckedRental, link: ProximityLink): Promise<MeetingToken | null> {
  checkHandover(act, r);
  const h = actHash(act);
  return agent.answerMeeting(link, q => q.escrow === id && q.peerRole === 'owner' && q.about === h);
}
/** The meeting at return: the amounts in the act have been recalculated; the confirmation is only for this act. */
export async function signReturn(agent: Agent, id: HashId, act: Act, handover: Act, r: CheckedRental, link: ProximityLink): Promise<MeetingToken | null> {
  checkReturn(act, handover, r);
  const h = actHash(act);
  return agent.answerMeeting(link, q => q.escrow === id && q.peerRole === 'owner' && q.about === h);
}

/** A dispute goes to the arbiter: the disputed fact stops the automation, the deposit is the arbiter fee (the loser pays), and a statement. */
export async function disputeRental(agent: Agent, id: HashId, reason: string) {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('no such rental');
  const t = a.offer.terms as Record<string, Json>, arb = a.offer.roles.arbiter!;
  const q = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === arb)!;
  const fee = ((q.terms as Record<string, Json>).fee as unknown as Money).amount;
  const pay = (t.payment as unknown as { pay_to: Record<string, OwnerQuoteTerms['pay_to']> }).pay_to;
  const f = await agent.deals.fact(id, 'disputed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'the network did not accept the dispute');
  const d = await agent.deals.deposit(id, [{ payout: PAYOUT.arbiter, cap: fee, to: pay.arbiter! }], 'renter');
  if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
  return openDispute(new HttpChannel(String(t.arbiter_url)), agent.keys, arb, id, reason);
}

// ---------- rental extension and post-return fines (ADR 0043) ----------

/**
 * Extend by extraDays days: the fact `extended { until }`, and the owner signs the same fact if the vehicle is free
 * and the extra days are covered by the deposit. The extra days are paid from the deposit under the return act (at the booking price).
 */
export async function extendRental(agent: Agent, id: HashId, r: CheckedRental, extraDays: number): Promise<string> {
  if (!r.terms.plan.extend_ms) throw new Error('the booking does not provide for an extension');
  const end = Date.parse(r.terms.from) + r.terms.days * r.terms.plan.day_ms, until = end + extraDays * r.terms.plan.day_ms;
  if (until - end > r.terms.plan.extend_ms) throw new Error('longer than the booking allows');
  if (extraDays * r.price.per_day.amount > r.price.deposit.amount) throw new Error('the extra days are not covered by the deposit: a new booking is needed');
  const at = new Date(until).toISOString();
  const f = await agent.deals.fact(id, 'extended', { until: at });
  if (!f.ok) throw new Error(f.error ?? 'the network did not accept it');
  const { request, createEnvelope } = await import('accord-core');
  const res = await request(new HttpChannel(r.url), agent.keys, createEnvelope(agent.keys, { to: r.owner, type: 'rental.extend', body: { agreement: id } }), 'rental.extend');
  return String((res.body as { until?: unknown }).until);
}

/**
 * Post-return fine: collect the authority's document from the owner and check it — a signature of an authority entitled to issue fines,
 * the same plate, the violation between handover and return, the digest is the one in the network. Accept it: the surcharge
 * under the act plus the fine leaves the deposit (hidden, with openings to both parties). Otherwise an error, then a dispute.
 */
export async function settleFine(agent: Agent, id: HashId, r: CheckedRental, acts: { handover: Act; ret: Act }) {
  const { request, createEnvelope, verifyDocumentPresentation, documentDigest } = await import('accord-core');
  const res = await request(new HttpChannel(r.url), agent.keys, createEnvelope(agent.keys, { to: r.owner, type: 'rental.fine', body: { agreement: id } }), 'rental.fine');
  const v = verifyDocumentPresentation((res.body as { presentation?: unknown }).presentation, r.owner, (await agent.trust()).view);
  if (!v.ok) throw new Error(`fine document: ${v.errors.join('; ')}`);
  if (!v.signers.some(s => s.kind === 'organization' && s.claims.traffic_authority === true)) throw new Error('the fine was not issued by an authority entitled to do so');
  const claimed = (agent.party?.deal(id)?.facts ?? []).find(f => f.event === 'fine' && f.role === 'owner');
  if (!claimed || (claimed.data as { about?: unknown }).about !== documentDigest(v.document)) throw new Error('the document is not the one claimed in the network');
  const at = Date.parse(String(v.fields.at));
  if (v.fields.plate !== r.terms.plate) throw new Error('the fine is for another plate');
  if (!(at >= Date.parse(acts.handover.at) && at <= Date.parse(acts.ret.at))) throw new Error('the violation is outside the rental period');
  const amount = (v.fields.amount as unknown as Money);
  if (amount?.currency !== r.price.deposit.currency || !Number.isSafeInteger(amount.amount) || amount.amount <= 0) throw new Error('the fine amount is not in the deposit currency');
  const both = [agent.did, r.owner];
  const f = await agent.deals.fact(id, 'fine_settled', { about: documentDigest(v.document) }, 'renter', { deposit: { value: (acts.ret.overtime ?? 0) + amount.amount, to: both } });
  if (!f.ok) throw new Error(f.error ?? 'the network did not accept it');
  return { offense: v.fields.offense, amount };
}
