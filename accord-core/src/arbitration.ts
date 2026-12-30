// Arbitration: messages from the parties to the arbiter. The arbiter's ruling is a "ruling" fulfillment fact (section
// 05). spec: 06
export const MT_ARBITER_DISPUTE = 'arbiter.dispute';
export const MT_ARBITER_EVIDENCE = 'arbiter.evidence';
export const MT_ARBITER_CASE = 'arbiter.case';
/** Stream: a party follows its case (statements, evidence, ruling). */
export const MT_ARBITER_WATCH = 'arbiter.watch';
/** The holder of the arbiter's quote asks where another side of the deal is now: { quote: id, side: did } → { url }, null — it has told no new address (ADR 0144). */
export const MT_ARBITER_WHERE = 'arbiter.where';
/** arbiter → its accreditor: { url } — its address now; the reply is the same (ADR 0146). */
export const MT_ACCREDITOR_ADDRESS = 'accreditor.address';
/** Where an arbiter is now by the journals of our accreditors; null — unknown, then the address in the deal is used. */
export type ArbiterUrl = (arbiter: Did) => string | null | Promise<string | null>;
/** Arbiter's ruling event: data — { <role>: amount, …, reason }. */
export const RULING_EVENT = 'ruling';
export const ARBITER_ROLE = 'arbiter';

import type { SchemaBody } from './schema.ts';
import { request } from './http.ts';
import { createEnvelope, type Channel } from './envelope.ts';
import { isDid, keyPairFromSeed, type Did, type KeyPair } from './identity.ts';
import { canonicalBytes, canonicalString, hashId, type HashId, type Json } from './canonical.ts';
import { verifyQuote, type Quote } from './quote.ts';
import { offerId, partiesOf, type Agreement, type Offer } from './agreement.ts';

export interface ArbiterCase {
  agreement: HashId;
  status: 'open' | 'ruled';
  opened_by: Did | null;
  statement: string | null;
  opened_at: string | null;
  evidence: { from: Did; text: string; data: Json; at: string }[];
  ruling: Json | null;
  /** A dispute in an open deal: until when the sides that have not spoken yet may answer (waiting — their roles). Before that there is no ruling without them (§Time for an answer, ADR 0156). */
  answer?: { until: string; waiting: string[] };
  /** The case is an appeal (§Appeal, ADR 0164): the ruling it is against and until when we may rule; after that the first ruling stands. */
  appeal?: { ruling: Json; until: string };
  /** Our ruling has been appealed: another arbiter has the last word. */
  appealed?: true;
  /** The case is a claim after a closed deal (§Claim): until when the other side may answer, when it was told. Not told yet — answer_until is how long the arbiter tries to reach it. */
  claim?: { about: HashId; answer_until: string; told: string | null };
}

/** Open a dispute with the arbiter drawn for the deal: the party's statement and the agreement itself — the arbiter has not seen it before. */
export const openDispute = async (ch: Channel, keys: KeyPair, arbiter: Did, deal: Agreement, statement: string, data: Json = null, acting?: string) =>
  (await request(ch, keys, createEnvelope(keys, { to: arbiter, type: MT_ARBITER_DISPUTE, body: { agreement: offerId(deal.offer), deal, statement, data, ...(acting ? { acting } : {}) } as unknown as Json }), MT_ARBITER_CASE)).body as unknown as ArbiterCase;

/** Send the arbiter evidence or an explanation in the case. */
export const sendEvidence = async (ch: Channel, keys: KeyPair, arbiter: Did, agreement: HashId, text: string, data: Json = null, acting?: string) =>
  (await request(ch, keys, createEnvelope(keys, { to: arbiter, type: MT_ARBITER_EVIDENCE, body: { agreement, text, data, ...(acting ? { acting } : {}) } }), MT_ARBITER_CASE)).body as unknown as ArbiterCase;

import { sha256 } from '@noble/hashes/sha2.js';
import { utf8, concat } from './bytes.ts';
import { seal, unseal, type Sealed } from './sealed.ts';

export interface DealTotal { amount: number; currency: string }

/**
 * Body of a quote request to the arbiter. The deal amount is sealed for the requester and the arbiter: the quote
 * repeats the request (the request field), and arbiters' quotes are put into the offer and seen by all parties (spec 06
 * §The arbiter in the agreement).
 */
export const arbiterQuoteRequest = async (profile: string, total: DealTotal, arbiter: Did, me: Did): Promise<Json> =>
  ({ profile, total: await seal(total as unknown as Json, [me, arbiter]) }) as unknown as Json;

/** Deal amount from a quote request — sealed only; an open amount is refused: all parties would see it. */
export async function arbiterRequestTotal(body: unknown, keys: KeyPair): Promise<DealTotal> {
  const s = (body as { total?: unknown } | null)?.total as Sealed | undefined;
  if (!s || (s as { v?: unknown }).v !== 1) throw new Error('the deal amount sealed for us is required: { total: Sealed }');
  const t = await unseal(s, keys) as unknown as DealTotal;
  if (!t || !Number.isSafeInteger(t.amount) || t.amount <= 0 || typeof t.currency !== 'string') throw new Error('deal amount: { amount, currency }');
  return t;
}

// ---------- the arbiter's seat (spec 06 §The arbiter in the agreement, ADR 0122) ----------

/** One of the arbiters all parties agree to: its quote is the promise to judge if the lot falls on it. */
export interface ArbiterCandidate { did: Did; key: Did; url: string | null }
/**
 * The arbiter's place in a deal while nobody holds it. The payment plan names the seat's key and payout address; who takes the place the
 * network decides by lot after a dispute. keys — the seat's own keys: all who have the candidates' quotes can derive them, so they sign nothing;
 * the network gives the payout only to the drawn one.
 */
export interface ArbiterSeat<A = Json> { keys: KeyPair; did: Did; pay_to: A; /** The highest fee among the candidates: the deposit in a dispute. */ fee: DealTotal; draw: Draw; candidates: ArbiterCandidate[] }

/**
 * An appeal (spec 06 §Appeal, ADR 0164): ms — how long a ruling waits for one before the money moves; judge_ms — how long the arbiter drawn for the
 * appeal has: if it is silent, the first ruling stands.
 */
export interface AppealTimes { ms: number; judge_ms: number }
/** The role filled by lot: in the payment plan. */
export interface Draw { role: string; keys: Did[]; appeal?: AppealTimes }
export const MAX_APPEAL_MS = 30 * 86_400_000, MAX_JUDGE_MS = 90 * 86_400_000;
export const isAppealTimes = (x: unknown): x is AppealTimes => { const a = x as AppealTimes | null; return !!a && typeof a === 'object' && Object.keys(a).length === 2 && [[a.ms, MAX_APPEAL_MS], [a.judge_ms, MAX_JUDGE_MS]].every(([v, m]) => Number.isSafeInteger(v) && v! > 0 && v! <= m!); };

/** The most arbiters in one lot: of more common ones the first by did are taken, the same for all parties. */
export const MAX_LOT = 16;
const SEAT = utf8('accord/arbiter-seat/v0\n');
interface ArbiterTerms { fee?: DealTotal; deal_key?: unknown; url?: unknown; appeal?: unknown }

/** The seat of the arbiters whose quotes are given (all with a suitable fee). address — the shielded address of a key pair. */
export function buildSeat<A>(quotes: Quote[], address: (seat: KeyPair) => A, urls: Record<Did, string> = {}): ArbiterSeat<A> {
  if (!quotes.length) throw new Error('no arbiter is suitable');
  const sorted = [...quotes].sort((x, y) => x.issuer < y.issuer ? -1 : 1).slice(0, MAX_LOT);
  if (new Set(sorted.map(q => q.issuer)).size !== sorted.length) throw new Error('two quotes from one arbiter');
  const terms = sorted.map(q => q.terms as unknown as ArbiterTerms), currency = terms[0]!.fee?.currency;
  const fees = sorted.map(q => arbiterQuoteFee(q));
  if (typeof currency !== 'string' || terms.some(t => t.fee?.currency !== currency || !isDid(t.deal_key)) || fees.some(f => !Number.isSafeInteger(f))) throw new Error('arbiter quotes: a fee in one currency and a deal key are needed');
  const keys = keyPairFromSeed(sha256(concat(SEAT, canonicalBytes(sorted.map(q => hashId(q as unknown as Json))))));
  const candidates = sorted.map((q, i) => ({ did: q.issuer, key: terms[i]!.deal_key as Did, url: typeof terms[i]!.url === 'string' ? terms[i]!.url as string : urls[q.issuer] ?? null }));   // the address signed by the arbiter itself comes first
  // an appeal needs another arbiter and the consent of all of them: the longest times count
  const times = terms.map(t => t.appeal), fee = Math.max(...fees);
  const appeal = candidates.length > 1 && fee > 0 && times.every(isAppealTimes) ? { ms: Math.max(...times.map(t => t.ms)), judge_ms: Math.max(...times.map(t => t.judge_ms)) } : null;
  return { keys, did: keys.did, pay_to: address(keys), fee: { amount: fee, currency }, draw: { role: ARBITER_ROLE, keys: candidates.map(c => c.key).sort(), ...(appeal ? { appeal } : {}) }, candidates };
}

interface SeatTerms { arbiter_quotes?: Quote[]; arbiter_urls?: Record<Did, string>; payment?: { currency?: string; keys?: Record<string, Did>; pay_to?: Record<string, unknown>; plan?: { draw?: { role?: string; keys?: Did[] } } } }
const same = (x: unknown, y: unknown) => canonicalString((x ?? null) as Json) === canonicalString((y ?? null) as Json);

/** The arbiter's seat in an agreement; null — the deal has no arbiter. The quotes are in terms.arbiter_quotes, who of them is in the lot — in the plan. */
export function offerSeat<A>(offer: Offer, address: (seat: KeyPair) => A): ArbiterSeat<A> | null {
  const t = offer.terms as unknown as SeatTerms | null, draw = t?.payment?.plan?.draw;
  if (!draw) return null;
  const quotes = (Array.isArray(t!.arbiter_quotes) ? t!.arbiter_quotes : []).filter(q => (draw.keys ?? []).includes((q?.terms as unknown as ArbiterTerms | null)?.deal_key as Did));
  const seat = buildSeat(quotes, address, t!.arbiter_urls ?? {});
  if (!same(draw, seat.draw) || t!.payment!.keys?.[ARBITER_ROLE] !== seat.did || !same(t!.payment!.pay_to?.[ARBITER_ROLE], seat.pay_to) || t!.payment!.currency !== seat.fee.currency)
    throw new Error('the arbiter\'s seat in the payment does not match the arbiters\' quotes');
  return seat;
}

/**
 * A party's check of the arbiter in an offer: the lot is among exactly the eligible ones (the common ones with a suitable fee: the party has
 * filtered them itself), their quotes are genuine, given to the author and valid at the time of the offer. Nobody eligible — there must be no seat.
 */
export function verifySeat<A>(offer: Offer, eligible: readonly Did[], address: (seat: KeyPair) => A): ArbiterSeat<A> | null {
  const seat = offerSeat(offer, address);
  if (ARBITER_ROLE in offer.roles) throw new Error('nobody holds the arbiter\'s role before a dispute');
  const pay = (offer.terms as unknown as SeatTerms | null)?.payment;
  if (!seat) {
    if (eligible.length) throw new Error('the arbiter must be drawn by the network from the common ones with a suitable fee');
    if (pay?.keys?.[ARBITER_ROLE] !== undefined) throw new Error('there is no suitable common arbiter: the deal goes without one');
    return null;
  }
  if (!same(seat.candidates.map(c => c.did), [...new Set(eligible)].sort().slice(0, MAX_LOT))) throw new Error('the lot must be among all the common arbiters with a suitable fee, and only them');
  if (seat.candidates.some(c => partiesOf(offer).includes(c.did))) throw new Error('a party to the deal cannot be its arbiter');
  for (const q of (offer.terms as unknown as SeatTerms).arbiter_quotes!.filter(q => seat.candidates.some(c => c.did === q.issuer))) {
    const v = verifyQuote(q, { to: offer.author });
    if (!v.ok) throw new Error(`arbiter quote: ${v.errors.join('; ')}`);
    if (q.profile !== ARBITER_PROFILE || Date.parse(q.expires_at) < Date.parse(offer.created_at)) throw new Error('an arbiter quote is not for this or has expired');
  }
  return seat;
}
/** The quote of the arbiter drawn for a deal by its key: for a review it links the arbiter to the key (spec 07). */
export const drawnQuote = (offer: Offer, key: Did | undefined): Quote | null =>
  ((offer.terms as unknown as SeatTerms | null)?.arbiter_quotes ?? []).find(q => key !== undefined && (q.terms as unknown as ArbiterTerms | null)?.deal_key === key) ?? null;
/** Profile of an arbiter's quote. */
export const ARBITER_PROFILE = 'arbiter/v0';

/** A payment plan with the arbiter's seat, and the profile's plan inside it: a party compares the rest with its own (the lot is checked by verifySeat). */
export const withSeat = <P extends object>(plan: P, seat: { draw: Draw } | null): P => seat ? { ...plan, draw: seat.draw } : plan;
export const withoutSeat = <P extends object>(plan: P): P => { const { draw: _, ...rest } = (plan ?? {}) as P & { draw?: unknown }; return rest as P; };
/** The parties of a deal the drawn arbiter's keys and payout are named by: what goes into payment.keys and payment.pay_to. */
export const seatParts = <A>(seat: ArbiterSeat<A> | null) => ({ keys: (seat ? { [ARBITER_ROLE]: seat.did } : {}) as Record<string, Did>, pay_to: (seat ? { [ARBITER_ROLE]: seat.pay_to } : {}) as Record<string, A> });

/**
 * Who takes part in the lot: the common ones whose fee is within the absolute cap of every party. Quotes of all the common ones are needed,
 * otherwise nobody can tell that a suitable one was not left out.
 */
export function eligibleArbiters(o: { lists: Did[][]; caps: ArbiterFeeCap[]; quotes: Quote[]; total?: number; currency?: string }): { pool: Did[]; missing: Did[]; eligible: Did[] } {
  const pool = [...new Set(commonArbiters(...o.lists))], fees = new Map<Did, number>();
  for (const q of o.quotes) {
    if (fees.has(q.issuer)) throw new Error('two quotes from one arbiter');
    const t = q.terms as unknown as ArbiterTerms | null, usable = isDid(t?.deal_key) && (o.currency === undefined || t!.fee?.currency === o.currency);
    fees.set(q.issuer, usable ? arbiterQuoteFee(q, o.total) : Infinity);   // a bad quote takes only its author out of the lot, not the whole lot
  }
  return { pool, missing: pool.filter(d => !fees.has(d)), eligible: pool.filter(d => fees.has(d) && o.caps.every(c => fees.get(d)! <= c.max)) };
}

/** Common arbiters: those present in all lists. */
export const commonArbiters = (...lists: Did[][]): Did[] => lists.reduce((acc, l) => acc.filter(d => l.includes(d)));

/**
 * Arbiter's fee bracket: deals up to `upto` inclusive (above the upper bound of the previous bracket) pay `fee`.
 * `upto: null` — the last bracket, without an upper bound.
 */
export interface FeeBracket { upto: number | null; fee: number }
/**
 * Arbiter's tariff — brackets by deal amount (spec: 06 §The arbiter in the agreement, ADR 0024). The fee is the same
 * across a bracket, so an open fee reveals only the range of the amount, not the amount itself.
 */
export interface ArbiterTariff { currency: string; brackets: FeeBracket[] }
/** A bracket is no narrower than this: the upper bound of each next one is at least twice that of the previous one. */
export const MIN_BRACKET_RATIO = 2;
export const MAX_BRACKETS = 16;

/** Tariff errors; an empty list means the tariff is valid. */
export function tariffErrors(t: ArbiterTariff): string[] {
  const e: string[] = [];
  if (!t || typeof t.currency !== 'string' || !t.currency) return ['tariff.currency: a currency is required'];
  const b = t.brackets;
  if (!Array.isArray(b) || b.length === 0) return ['tariff.brackets: at least one bracket is required'];
  if (b.length > MAX_BRACKETS) e.push(`tariff.brackets: at most ${MAX_BRACKETS}`);
  let prev = 0, prevFee = 0;
  b.forEach((x, i) => {
    const last = i === b.length - 1;
    if (!Number.isSafeInteger(x.fee) || x.fee < 0) e.push(`brackets[${i}].fee: an integer not less than 0`);
    else if (x.fee < prevFee) e.push(`brackets[${i}].fee: the fee must not decrease as the amount grows`);
    else prevFee = x.fee;
    if (x.upto === null) { if (!last) e.push(`brackets[${i}].upto: null is only for the last bracket`); return; }
    if (!Number.isSafeInteger(x.upto) || x.upto <= 0) { e.push(`brackets[${i}].upto: an integer greater than 0`); return; }
    if (i > 0 && x.upto < prev * MIN_BRACKET_RATIO) e.push(`brackets[${i}].upto: the bracket ratio is below ${MIN_BRACKET_RATIO} — it reveals the amount`);
    prev = x.upto;
  });
  return e;
}

/** Bracket for a deal amount: `{ from, upto, fee }` (from is exclusive), or null if the amount is above the last bracket. */
export function tariffBracket(t: ArbiterTariff, total: number): { from: number; upto: number | null; fee: number } | null {
  let from = 0;
  for (const x of t.brackets) {
    if (x.upto === null || total <= x.upto) return { from, upto: x.upto, fee: x.fee };
    from = x.upto;
  }
  return null;
}

/** Arbiter's fee for a deal of amount total by its tariff; null — the amount is outside the tariff, the arbiter does not take it. */
export const tariffFee = (t: ArbiterTariff, total: number): number | null => tariffBracket(t, total)?.fee ?? null;

/**
 * Fee from the arbiter's quote, for filtering by caps (spec: 06 §The arbiter in the agreement). A tariff with brackets
 * narrower than ×2, a fee not from its brackets or — if the party knows the amount (total) — not from the bracket of
 * that amount: the arbiter is unsuitable, the fee is Infinity, and any cap filters it out.
 */
export function arbiterQuoteFee(q: { terms: unknown }, total?: number): number {
  const t = q.terms as { fee?: { amount?: unknown; currency?: unknown }; tariff?: ArbiterTariff } | null;
  const fee = t?.fee?.amount;
  if (!t?.tariff || typeof fee !== 'number' || !Number.isSafeInteger(fee) || tariffErrors(t.tariff).length) return Infinity;
  if (t.fee!.currency !== t.tariff.currency || !t.tariff.brackets.some(b => b.fee === fee)) return Infinity;
  if (total !== undefined && tariffFee(t.tariff, total) !== fee) return Infinity;
  return fee;
}

/**
 * Percentage tariff (in hundredths of a percent, 200 = 2%), not less than min and not more than max. Suitable where the
 * fee is private and visible only to parties who know the amount anyway (an insurer's premium), not for an open arbiter
 * fee.
 */
export interface PercentTariff { bp: number; min: number; max: number; currency: string }
export const percentFee = (t: PercentTariff, total: number): number => Math.min(t.max, Math.max(t.min, Number((BigInt(total) * BigInt(t.bp) + 5_000n) / 10_000n)));
/** Cap on the arbiter fee a party accepts: at most bp of the deal amount and at most max. */
export interface ArbiterFeeCap { bp: number; max: number }

export const withinCap = (fee: number, total: number, cap: ArbiterFeeCap): boolean => fee <= cap.max && BigInt(fee) * 10_000n <= BigInt(total) * BigInt(cap.bp);

// ---------- finding arbiters through an indexer (spec 06 §Finding arbiters, ADR 0157) ----------

/** Record type of an arbiter's listing at indexers. */
export const RT_ARBITER_LISTING = 'arbiter.listing';
/** The schema of arbiters' listings: the same at every indexer that takes them. A listing is what the arbiter says about itself; that it may judge is said only by an accreditor's journal. */
export const ARBITER_SCHEMA: SchemaBody = {
  v: 0, name: 'arbiters', version: '0', description: 'Arbiters: what they judge, at what tariff, in which languages',
  record_types: { [RT_ARBITER_LISTING]: { key: 'currency', description: 'One listing per currency', fields: {
    name: { type: 'string', required: true, search: true, max: 200 },
    about: { type: 'text', search: true, max: 4000 },
    currency: { type: 'string', required: true, filter: true, max: 20 },
    brackets: { type: 'array', required: true, max: MAX_BRACKETS, items: { type: 'object', fields: { upto: { type: 'integer', min: 1 }, fee: { type: 'integer', required: true, min: 0 } } } },
    profiles: { type: 'array', max: 100, items: { type: 'string', max: 100, filter: true } },
    languages: { type: 'array', max: 50, items: { type: 'string', max: 20, filter: true } },
    country: { type: 'string', filter: true, max: 2 },
    answer_hours: { type: 'integer', min: 0 },
  } } },
};
/** upto is absent in the last bracket without an upper bound: a listing has no null. profiles — what it judges, without it — any deals. */
export interface ArbiterListing { name: string; about?: string; currency: string; brackets: { upto?: number; fee: number }[]; profiles?: string[]; languages?: string[]; country?: string; answer_hours?: number }
export const listedTariff = (l: ArbiterListing): ArbiterTariff => ({ currency: l.currency, brackets: l.brackets.map(b => ({ upto: b.upto ?? null, fee: b.fee })) });
