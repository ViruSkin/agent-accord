// The arbiter's seat in a deal (spec 06 §The arbiter in the agreement, ADR 0122) with a shielded payout address, and what follows after a dispute:
// the network draws one of the candidates, the parties hand it the case.
import { sha256 } from '@noble/hashes/sha2.js';
import { ARBITER_ROLE, AccordError, HttpChannel, eligibleArbiters, commonArbiters, type ArbiterFeeCap, type DealTotal, buildSeat, concat, offerSeat, openDispute, revealKey, seal, sealedParts, sendEvidence, utf8, verifySeat, type Agreement, type ArbiterCandidate, type ArbiterCase, type ArbiterSeat as Seat, type ArbiterUrl, type Channel, type Did, type Json, type KeyPair, type Offer, type Quote, offerId } from 'accord-core';
import { fieldOf, hex, ownerOf } from './zk.ts';
import type { ShieldedAddress } from './wallet.ts';
import type { Party } from './party.ts';

export type ArbiterSeat = Seat<ShieldedAddress>;
/** The spending key of a shielded wallet comes from an Accord secret: one key per person for both signatures and the wallet (spec 12 §Shielded wallets). */
export const spendingKey = (secret: Uint8Array): bigint => fieldOf(sha256(concat(secret, utf8('accord/shielded/sk/v0'))));
/** The shielded address of a key pair. */
export const addressOf = (k: KeyPair): ShieldedAddress => ({ did: k.did, owner: hex(ownerOf(spendingKey(k.secretKey))) });

/** The seat of these arbiters: for whoever puts the deal together. */
export const arbiterSeat = (quotes: Quote[], urls: Record<Did, string> = {}): ArbiterSeat => buildSeat(quotes, addressOf, urls);
/** The seat in an agreement; null — there is no arbiter. */
export const seatOf = (offer: Offer): ArbiterSeat | null => offerSeat(offer, addressOf);
/** A party's check of the seat in an offer: the lot is among exactly the eligible ones. */
export const checkSeat = (offer: Offer, eligible: readonly Did[]): ArbiterSeat | null => verifySeat(offer, eligible, addressOf);

// ---------- the usual lot: each side has a list of arbiters and a cap on the fee (spec 06 §Choosing the arbiter) ----------

/** What a side states about arbiters: in its quote or, for the author, in the offer's terms. */
export interface ArbiterRules { arbiters?: Did[]; arbiter_fee_cap?: ArbiterFeeCap }
/** The arbiters a person trusts and where to find them. */
export interface TrustedArbiters { trusted: { did: Did; url: string }[]; fee_cap?: ArbiterFeeCap }
/** The author's part of an offer about the arbiter. */
export interface LotTerms { arbiter_pool: Did[]; arbiter_fee_cap: ArbiterFeeCap; arbiter_quotes: Quote[]; arbiter_urls: Record<Did, string> }

/** The author gathers the lot: quotes of all the common arbiters, the seat of those whose fee is within everyone's cap. seat: null — nobody is suitable. */
export async function gatherLot(client: { requestArbiterQuote(arbiter: Did, url: string, profile: string, total: DealTotal): Promise<Quote> }, profile: string, total: DealTotal, me: TrustedArbiters, others: ArbiterRules[], cap: ArbiterFeeCap): Promise<{ seat: ArbiterSeat | null; common: number; terms: LotTerms }> {
  const mine = me.trusted.map(a => a.did), myCap = me.fee_cap ?? cap, lists = [...others.map(o => o.arbiters ?? []), mine], url = (d: Did) => me.trusted.find(a => a.did === d)!.url;
  const pool = [...new Set(commonArbiters(...lists))];
  // whoever did not answer is not in the lot; the other sides may refuse such an offer — then a new one is made
  const quotes = (await Promise.all(pool.map(d => client.requestArbiterQuote(d, url(d), profile, total).catch(() => null)))).filter((q): q is Quote => q !== null);
  const { eligible } = eligibleArbiters({ lists, caps: [...others.map(o => o.arbiter_fee_cap ?? cap), myCap], quotes, total: total.amount, currency: total.currency });
  const urls = Object.fromEntries(quotes.map(q => [q.issuer, url(q.issuer)]));
  return { seat: eligible.length ? arbiterSeat(quotes.filter(q => eligible.includes(q.issuer)), urls) : null, common: pool.length,
    terms: { arbiter_pool: mine, arbiter_fee_cap: myCap, arbiter_quotes: quotes, arbiter_urls: urls } };
}
/** A side checks the lot in an offer: others — the quotes of the sides (ours among them), mine — our list now. null — the deal goes without an arbiter. */
export function checkLot(offer: Offer, others: ArbiterRules[], mine: readonly Did[], cap: ArbiterFeeCap): ArbiterSeat | null {
  const no = (m: string) => new AccordError('forbidden', m), t = offer.terms as unknown as Partial<LotTerms> & { payment?: { currency?: string } }, currency = t.payment?.currency;
  try {
    const { missing, eligible } = eligibleArbiters({ lists: [...others.map(o => o.arbiters ?? []), t.arbiter_pool ?? []], caps: [...others.map(o => o.arbiter_fee_cap ?? cap), t.arbiter_fee_cap ?? cap], quotes: t.arbiter_quotes ?? [], ...(currency ? { currency } : {}) });
    if (missing.length) throw no('quotes from all common arbiters are required — otherwise the filtering cannot be checked');
    const seat = checkSeat(offer, eligible);
    if (seat?.candidates.some(c => !mine.includes(c.did))) throw no('an arbiter in the lot is not on our trusted list');
    return seat;
  } catch (e) { throw e instanceof AccordError ? e : no((e as Error).message); }
}

/** The arbiter the network has drawn for a deal: waits for the lot (the next block after the dispute). at — where it is now (ADR 0146). */
export async function drawnArbiter(party: Party, offer: Offer, at: ArbiterUrl = () => null): Promise<ArbiterCandidate> {
  const seat = seatOf(offer);
  if (!seat) throw new Error('the deal has no arbiter');
  const key = await party.drawn(offerId(offer), ARBITER_ROLE);
  const c = seat.candidates.find(x => x.key === key);
  if (!c) throw new Error('the drawn key is not from the arbiters\' quotes');
  return { ...c, url: await at(c.did) ?? c.url };
}
/** Hand the case to the drawn arbiter: the statement and the agreement. The dispute itself is already on the network as a fact. */
export async function disputeWithDrawn(party: Party, keys: KeyPair, deal: Agreement, reason: string, data: Json = null, channel: (url: string) => Channel = u => new HttpChannel(u), at?: ArbiterUrl, acting?: string): Promise<ArbiterCase> {
  const a = await drawnArbiter(party, deal.offer, at);
  if (!a.url) throw new Error('the address of the drawn arbiter is not known');
  return openDispute(channel(a.url), keys, a.did, deal, reason, data, acting);
}
/**
 * Appeal a ruling (spec 06 §Appeal, ADR 0164): the fee of one more arbiter goes into the deal, the network draws it among the others, it gets the case. Possible
 * until deal.standing.until. The fee is not returned if that arbiter rules.
 */
export async function appealRuling(party: Party, keys: KeyPair, deal: Agreement, reason: string, data: Json = null, channel: (url: string) => Channel = u => new HttpChannel(u), at?: ArbiterUrl, acting?: string): Promise<ArbiterCase> {
  const id = offerId(deal.offer), seat = seatOf(deal.offer), d = party.deal(id), own = party.keyFor(id).did;
  if (!seat?.draw.appeal || !d) throw new Error('a ruling in this deal cannot be appealed');
  const role = Object.keys(d.keys).find(r => d.keys[r] === own);
  if (!role) throw new Error('we are not a side of this deal');
  // the deposit may have gone through and the message not: then only the case is handed over
  if (d.standing?.by !== role) {
    if (!d.standing || d.standing.by !== undefined) throw new Error('there is no ruling that can be appealed now');
    const r = await party.deposit(id, role, seat.fee.currency, [{ payout: d.plan.payouts.findIndex(p => p.to === ARBITER_ROLE), cap: seat.fee.amount, to: seat.pay_to }], undefined, true);
    if (!r.ok) throw new Error(`the network did not accept the appeal: ${r.error}`);
  }
  return disputeWithDrawn(party, keys, deal, reason, data, channel, at, acting);
}
/**
 * Show the drawn arbiter sealed parts of the deal (spec 06 §Disclosure to the arbiter, ADR 0155): their content keys, sealed for it alone. parts — names in the
 * terms of the deal or of its quotes; opened — the keys we were given ourselves, by their commitments (a deal made for us).
 */
export async function showArbiter(party: Party, keys: KeyPair, deal: Agreement, o: { parts: string[]; text: string; opened?: Record<string, string> }, channel: (url: string) => Channel = u => new HttpChannel(u), at?: ArbiterUrl, acting?: string): Promise<ArbiterCase> {
  const from = [deal.offer.terms, ...deal.offer.quotes.map(q => q.terms)] as (Record<string, Json> | null)[], show: Record<string, string> = {};
  for (const name of o.parts) {
    const found = sealedParts(from.map(t => t && Object.hasOwn(t, name) ? t[name] : null));
    let ours = 0;
    for (const s of found) { const k = o.opened?.[s.commit] ?? await revealKey(s, keys).catch(() => null); if (k) { show[s.commit] = k; ours++; } }
    if (!ours) throw new Error(found.length ? `"${name}" is not sealed for us: we cannot show it` : `the deal has no sealed part "${name}"`);
  }
  const a = await drawnArbiter(party, deal.offer, at);
  if (!a.url) throw new Error('the address of the drawn arbiter is not known');
  return sendEvidence(channel(a.url), keys, a.did, offerId(deal.offer), o.text, { opened: await seal(show, [a.did]) as unknown as Json }, acting);
}
