// Hotels at the guest's agent (profile stay/v0, ADR 0077): a quote for dates with a check of the host's right (a license or a
// title document) and of the full price, an arbiter drawn by lot, a booking with the stay as lines by cancellation tiers and the guest's deposit
// in network escrow, cancellation by a fact, check-in and check-out as a meeting over the near channel only for an act (ADR 0076), a digital
// key as a holder document of the guest, a dispute.
import { arbiterQuoteFee, unseal, seal, commonArbiters, openDispute, HttpChannel, selectDisclosures, verifyCredentialBundle, request, createEnvelope, presentDocument,
  type Did, type Json, type Quote, type HashId, type ArbiterFeeCap, type MeetingToken, type ProximityLink, type HeldDocument, type DocumentPresentation } from 'accord-core';
import type { Agent, Hit } from '../../src/agent.ts';
import { PROFILE, KEY_TYPE, DEFAULT_FEE_CAP, stayPlan, stayLines, payoutsOf, priceOk, tiersOk, drawArbiter, checkRight, actHash,
  type Act, type Money, type HostQuoteTerms, type PricePart } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface ArbiterChoice { trusted: { did: Did; url: string }[]; fee_cap?: ArbiterFeeCap }
export interface CheckedStay {
  host: Did; url: string; quote: Quote; terms: HostQuoteTerms; price: PricePart; right: 'license' | 'title';
  arbiter: { did: Did; url: string; quote: Quote; fee: number }; arbiter_pool: Did[]; arbiter_quotes: Quote[]; arbiter_fee_cap: ArbiterFeeCap;
}

/**
 * A quote for dates from a hit (stay.room): the host's right to accept guests, the full price (the lines add up to the total,
 * nothing extra on site), the cancellation rules, an arbiter drawn by lot from the common ones.
 */
export async function quoteStay(agent: Agent, hit: Hit, o: { checkin: string; nights: number; guests: number; arbiters: ArbiterChoice }): Promise<CheckedStay> {
  if (!hit.url) throw new Error("the host's address is unknown");
  const room = (hit.record.body as unknown as { code: string }).code;
  const quote = await agent.deals.requestQuote(hit.author, hit.url, { room, checkin: o.checkin, nights: o.nights, guests: o.guests });
  const t = quote.terms as unknown as HostQuoteTerms;
  if (t.room !== room || t.nights !== o.nights || t.guests !== o.guests || Date.parse(t.checkin) !== Date.parse(o.checkin)) throw new Error('the quote is not for this room or dates');
  const view = (await agent.trust()).view;
  const right = checkRight({ host: hit.author, property: t.property, credential: t.credential, ...(t.title !== undefined ? { title: t.title } : {}), view, verify: verifyCredentialBundle });
  if (!right.ok) throw new Error(`the right to accept guests is not confirmed: ${right.errors.join('; ')}`);
  const price = await unseal(t.price as never, agent.keys) as unknown as PricePart;
  if (!priceOk(price) || price.nights !== o.nights) throw new Error('the price does not add up: lines and total');
  const listed = (hit.record.body as unknown as { price_from: Money }).price_from;
  if (price.night.currency !== listed.currency) throw new Error('the price is not in the catalog currency');
  if (!tiersOk(t.cancel, t.timing) || stayLines(price.total.amount, t.cancel).some(l => l.amount <= 0)) throw new Error('the cancellation rules do not add up');
  const mine = o.arbiters.trusted.map(a => a.did), myCap = o.arbiters.fee_cap ?? DEFAULT_FEE_CAP;
  const arbiter_quotes: Quote[] = [];
  for (const d of commonArbiters(t.arbiters, mine)) {
    const a = o.arbiters.trusted.find(x => x.did === d)!;
    try { arbiter_quotes.push(await agent.deals.requestArbiterQuote(a.did, a.url, PROFILE, { amount: price.total.amount + price.deposit.amount, currency: price.total.currency })); } catch { /* unavailable */ }
  }
  const fees = new Map(arbiter_quotes.map(q => [q.issuer, arbiterQuoteFee(q)] as const));
  const { pick } = drawArbiter({ lists: [t.arbiters, mine], caps: [t.arbiter_fee_cap, myCap], fees, seed: quote.id });
  if (!pick) throw new Error('no common arbiter has a suitable fee: a booking is impossible without an arbiter');
  return { host: hit.author, url: hit.url, quote, terms: t, price, right: right.how,
    arbiter: { did: pick, url: o.arbiters.trusted.find(x => x.did === pick)!.url, quote: arbiter_quotes.find(q => q.issuer === pick)!, fee: fees.get(pick)! },
    arbiter_pool: mine, arbiter_quotes, arbiter_fee_cap: myCap };
}

/**
 * Book: the guest's passport with only the fields required by law, sealed to the host; the stay as lines by cancellation
 * tiers; the guest's deposit — a night (for not leaving) and the rest (for damage) — is in escrow, not on a card and not a passport held at the desk.
 */
export async function bookStay(agent: Agent, c: CheckedStay, o: { chain: ChainRef }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const cred = agent.credentialState();
  if (!cred?.credential || !cred.disclosures) throw new Error('the guest has no passport');
  const ref = `stay:${c.quote.id}`;
  const at = c.arbiter.quote.terms as unknown as { deal_key: Did; pay_to: HostQuoteTerms['pay_to'] };
  const lines = stayLines(c.price.total.amount, c.terms.cancel);
  const terms = {
    room: c.terms.room, checkin: c.terms.checkin, nights: c.terms.nights, host_url: c.url,
    guest_credential: await seal({ credential: cred.credential, disclosures: selectDisclosures(cred.disclosures, c.terms.requires.fields) } as unknown as Json, [c.host]),
    price: await seal(c.price as unknown as Json, [agent.did, c.host]),
    arbiter_pool: c.arbiter_pool, arbiter_quotes: c.arbiter_quotes as unknown as Json, arbiter_fee_cap: c.arbiter_fee_cap as unknown as Json, arbiter_url: c.arbiter.url,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: c.price.total.currency, plan: stayPlan(c.terms.timing, c.terms.cancel, lines),
      keys: { guest: agent.dealKey(ref), host: c.terms.deal_key, arbiter: at.deal_key }, pay_to: { guest: agent.payTo(), host: c.terms.pay_to, arbiter: at.pay_to } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { guest: agent.did, host: c.host, arbiter: c.arbiter.did }, terms,
    quotes: [c.quote, c.arbiter.quote], urls: { [c.host]: c.url, [c.arbiter.did]: c.arbiter.url } });
  if (!res.ok) throw new Error(`the host did not accept the booking: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, lines.map(l => ({ cap: l.amount, to: c.terms.pay_to })));
  if (!f.ok) throw new Error(`the payment was not locked: ${f.error}`);
  const P = payoutsOf(lines.length);
  const d = await agent.deals.deposit(res.id, [{ payout: P.overstay, cap: c.price.night.amount, to: c.terms.pay_to }, { payout: P.damage, cap: c.price.deposit.amount - c.price.night.amount, to: c.terms.pay_to }], 'guest');
  if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
  return res.id;
}

const booking = (agent: Agent, id: HashId) => {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('no such booking');
  const q = a.offer.quotes.find(x => x.issuer === a.offer.roles.host)!;
  return { host: a.offer.roles.host!, url: String((a.offer.terms as Record<string, Json>).host_url), terms: q.terms as unknown as HostQuoteTerms, offer: a.offer };
};

/** Cancel a booking before check-in: what comes back is decided by the tiers in the plan, not by the host. */
export async function cancelStay(agent: Agent, id: HashId) {
  const r = await agent.deals.fact(id, 'cancel', {});
  if (!r.ok) throw new Error(r.error ?? 'the network did not accept it');
}
/** Fetch from the host the act that is to be confirmed by a meeting. */
export async function fetchAct(agent: Agent, id: HashId): Promise<{ pending: Act | null; checkin: Act | null }> {
  const b = booking(agent, id);
  const res = await request(new HttpChannel(b.url), agent.keys, createEnvelope(agent.keys, { to: b.host, type: 'stay.act', body: { agreement: id } }), 'stay.act');
  return res.body as unknown as { pending: Act | null; checkin: Act | null };
}
/** Check-in: the device confirms the meeting only for an act with the room type from the booking. null — refusal. */
export async function signCheckin(agent: Agent, id: HashId, act: Act, link: ProximityLink): Promise<MeetingToken | null> {
  const b = booking(agent, id);
  if (act.kind !== 'checkin') throw new Error('this is not a check-in act');
  if (act.room_type !== b.terms.room_type) throw new Error(`the act has room type "${act.room_type}", but "${b.terms.room_type}" was booked`);
  const h = actHash(act);
  return agent.answerMeeting(link, q => q.escrow === id && q.peerRole === 'host' && q.about === h);
}
/** Check-out: an act for the room where the guest stayed. */
export async function signCheckout(agent: Agent, id: HashId, act: Act, link: ProximityLink): Promise<MeetingToken | null> {
  const { checkin } = await fetchAct(agent, id);
  if (act.kind !== 'checkout' || !checkin || act.room !== checkin.room) throw new Error('this is not the check-out act of our room');
  const h = actHash(act);
  return agent.answerMeeting(link, q => q.escrow === id && q.peerRole === 'host' && q.about === h);
}
/** Digital key of the booking: a document held by the guest (the access data opens only with the guest's key). */
export async function keyOf(agent: Agent, id: HashId): Promise<HeldDocument | null> {
  const b = booking(agent, id);
  await agent.fetchDocuments(b.host, b.url);
  for (const h of agent.documents.list(KEY_TYPE)) {
    const f = Object.fromEntries(h.disclosures.map(d => [d.name, d.value])) as Record<string, Json>;
    if (f.booking === id) { await unseal(f.access as never, agent.keys); return h; }
  }
  return null;
}
/** Present the key to the lock over the near channel: the room and the term, without the access data. */
export const presentKey = (h: HeldDocument): DocumentPresentation => presentDocument(h, ['booking', 'room', 'from', 'until']);

/** A dispute goes to the arbiter: the deposit is the arbiter fee, and a statement. */
export async function disputeStay(agent: Agent, id: HashId, reason: string) {
  const b = booking(agent, id);
  const t = b.offer.terms as Record<string, Json>, arb = b.offer.roles.arbiter!;
  const q = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === arb)!;
  const fee = ((q.terms as Record<string, Json>).fee as unknown as Money).amount;
  const pay = t.payment as unknown as { pay_to: Record<string, HostQuoteTerms['pay_to']>; plan: { payouts: unknown[] } };
  const f = await agent.deals.fact(id, 'disputed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'the network did not accept the dispute');
  const d = await agent.deals.deposit(id, [{ payout: pay.plan.payouts.length - 1, cap: fee, to: pay.pay_to.arbiter! }], 'guest');
  if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
  return openDispute(new HttpChannel(String(t.arbiter_url)), agent.keys, arb, id, reason);
}
