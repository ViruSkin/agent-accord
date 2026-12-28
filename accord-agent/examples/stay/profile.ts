// Profile stay/v0 (accord-protocol/spec/domains/stay, ADR 0077): hotels — stays by the night. The full price is in the quote,
// cancellation rules are plan lines with their own terms, check-in and check-out are on-site handovers (ADR 0076), a host bond for
// the "no rooms" case, the guest's deposit in escrow, the digital key is a document. The same for both sides: copies in
// accord-node/examples/stay and accord-agent/examples/stay.
import { arbiterQuoteFee, hashId, commonArbiters, pickArbiter, verifyQuote, canonicalBytes, toB64u, verifyDocumentPresentation,
  type Did, type Json, type Offer, type Quote, type ArbiterFeeCap, type Credential, type Disclosure, type TrustView } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'stay/v0';
export const KEY_TYPE = 'stay.key';
/** The title document is shared by spheres (ADR 0078). */
export const TITLE_TYPE = 'property.title';
export const MAX_TIERS = 3;
export const MAX_NIGHTS = 30;
export interface Money { amount: number; currency: string }
export interface Geo { lat_e6: number; lon_e6: number }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/** Cancellation step: cancelling before until_ms (from the payment lock) returns refund_bp of the stay. */
export interface Tier { until_ms: number; refund_bp: number }
/** Terms from the payment lock: arrival, end of the arrival day (no-show), check-out; claim after check-in and check-out; check-out grace. */
export interface StayTiming { checkin_ms: number; noshow_ms: number; checkout_ms: number; claim_ms: number; grace_ms: number }
export interface PricePart { night: Money; nights: number; taxes: { name: string; amount: Money }[]; total: Money; deposit: Money; bond: Money }

export function tiersOk(tiers: Tier[], t: StayTiming): boolean {
  if (!Array.isArray(tiers) || tiers.length > MAX_TIERS) return false;
  for (let i = 0; i < tiers.length; i++) {
    const x = tiers[i]!, p = tiers[i - 1];
    if (!Number.isSafeInteger(x.until_ms) || !Number.isSafeInteger(x.refund_bp) || x.until_ms <= 0 || x.until_ms > t.checkin_ms) return false;
    if (x.refund_bp <= 0 || x.refund_bp > 10_000) return false;
    if (p && (x.until_ms <= p.until_ms || x.refund_bp >= p.refund_bp)) return false;
  }
  return true;
}
/** Stay lines: [non-refundable (if > 0), step 1, …]. The sum is total. */
export function stayLines(total: number, tiers: Tier[]): { amount: number; tier: number | null }[] {
  const R = tiers.map(x => Math.floor(total * x.refund_bp / 10_000));
  const out: { amount: number; tier: number | null }[] = [];
  const keep = total - (R[0] ?? 0);
  if (keep > 0) out.push({ amount: keep, tier: null });
  tiers.forEach((_, j) => out.push({ amount: R[j]! - (R[j + 1] ?? 0), tier: j }));
  return out;
}
export function priceOk(p: PricePart): boolean {
  const cur = p?.total?.currency, int = (m: Money) => Number.isSafeInteger(m?.amount) && m.amount > 0 && m.currency === cur;
  return !!cur && int(p.night) && int(p.total) && int(p.deposit) && int(p.bond) && Number.isSafeInteger(p.nights) && p.nights >= 1 && p.nights <= MAX_NIGHTS
    && Array.isArray(p.taxes) && p.taxes.every(x => typeof x.name === 'string' && int(x.amount))
    && p.night.amount * p.nights + p.taxes.reduce((s, x) => s + x.amount.amount, 0) === p.total.amount
    && p.deposit.amount > p.night.amount && p.bond.amount >= p.night.amount;
}

/** Payout numbers: stay lines from zero, then the host bond, a night and damage from the guest's deposit, the arbiter's fee. */
export const payoutsOf = (lines: number) => ({ bond: lines, overstay: lines + 1, damage: lines + 2, arbiter: lines + 3 });

/**
 * Booking plan. Cancelling before a step's deadline cancels its line at once (at the moment of the fact) — a late cancellation returns
 * nothing more; check-in and check-out happen only with a meeting of the guest over the near channel (ADR 0076).
 */
export function stayPlan(t: StayTiming, tiers: Tier[], lines: { tier: number | null }[]): PlanPublic {
  const checkedIn = { cosigned: { fact: 'checked_in', by: 'host', with: 'guest', near: true } };
  const checkedOut = { cosigned: { fact: 'checked_out', by: 'host', with: 'guest', near: true } };
  const disputed = { any: [{ fact: 'disputed', by: 'guest' }, { fact: 'disputed', by: 'host' }] };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  const cancel = { fact: 'cancel', by: 'guest' }, walked = { fact: 'walked', by: 'host' };
  const walkedBefore = { all: [walked, { not: checkedIn }] };
  const paid = { all: [checkedIn, { after: { fact: 'checked_in', by: 'host', ms: t.claim_ms } }, { not: disputed }] };
  const noShow = { all: [{ deadline: { ms: t.noshow_ms } }, { not: checkedIn }, { not: walked }, { not: cancel }, { not: disputed }] };
  const noStay = { all: [{ not: checkedIn }, { not: disputed }, { any: [cancel, walked, noShow] }] };
  const calm = { all: [checkedOut, { after: { fact: 'checked_out', by: 'host', ms: t.claim_ms } }, { not: disputed }] };
  const overstay = { all: [{ deadline: { ms: t.checkout_ms + t.grace_ms } }, checkedIn, { not: checkedOut }, { not: disputed }] };
  const field = (f: string) => [{ fact: 'ruling', by: 'arbiter', field: f }];
  const stay = lines.map((l, i) => {
    const u = l.tier === null ? null : tiers[l.tier]!.until_ms;
    const late = u === null ? { all: [cancel, { not: checkedIn }, { not: disputed }] } : { all: [cancel, { deadline: { ms: u } }, { not: checkedIn }, { not: disputed }] };
    const early = u === null ? null : { all: [cancel, { not: { deadline: { ms: u } } }, { not: checkedIn }] };
    return { to: 'host', amount_from: field(`stay_${i}`), release: { any: [paid, noShow, late, ruling] },
      cancel: early ? { any: [early, walkedBefore] } : walkedBefore };
  });
  return {
    payer: 'guest',
    payouts: [
      ...stay,
      // the host bond — to the guest, if there are no rooms
      { to: 'guest', from_deposit: 'host', amount_from: field('bond'), release: { any: [walkedBefore, ruling] }, cancel: { any: [checkedIn, { all: [cancel, { not: walked }] }, noShow] } },
      // from the guest's deposit: a night — if they do not check out, the rest — only by the arbiter's ruling
      { to: 'host', from_deposit: 'guest', amount_from: field('overstay'), release: { any: [overstay, ruling] }, cancel: { any: [calm, noStay] } },
      { to: 'host', from_deposit: 'guest', amount_from: field('damage'), release: ruling, cancel: { any: [calm, noStay] } },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { all: [{ not: disputed }, { any: [calm, noStay] }] } },
    ],
    refund_all: { fact: 'refund', by: 'host' },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

// ---------- acts ----------

/** Check-in or check-out act: room number, type (at check-in), photos of the condition. The hash is in the fact, the guest's meeting is under it. */
export interface Act { kind: 'checkin' | 'checkout'; room: string; room_type?: string; photos: string[]; at: string }
export const actHash = (a: Act): string => hashId(a as unknown as Json);

// ---------- right to host guests ----------

/** A hotel — lodging_license in the passport; a private host — a title document for this place from the property registry. */
export function checkRight(o: { host: Did; property: string; credential: unknown; title?: unknown; view: TrustView; verify: (b: unknown, d: Did, v: TrustView) => { ok: true; claims: Record<string, Json> } | { ok: false; errors: string[] } }): { ok: true; how: 'license' | 'title' } | { ok: false; errors: string[] } {
  const v = o.verify(o.credential, o.host, o.view);
  if (!v.ok) return { ok: false, errors: [`host passport: ${v.errors.join('; ')}`] };
  if (v.claims.lodging_license === true) return { ok: true, how: 'license' };
  if (o.title === undefined) return { ok: false, errors: ['no right to host guests: neither a license nor a title document'] };
  const t = verifyDocumentPresentation(o.title, o.host, o.view);
  if (!t.ok) return { ok: false, errors: t.errors };
  if (t.document.type !== TITLE_TYPE) return { ok: false, errors: ['this is not a title document'] };
  if (!t.signers.some(s => s.kind === 'organization' && s.claims.title_registry === true)) return { ok: false, errors: ['the document is not signed by a property registry'] };
  if (t.fields.property !== o.property) return { ok: false, errors: ['the document is for another place'] };
  return { ok: true, how: 'title' };
}

// ---------- host's quote ----------

export interface HostQuoteTerms {
  property: string; room: string; room_type: string; checkin: string; nights: number; guests: number;
  price: Json; cancel: Tier[]; timing: StayTiming;
  credential: BundleT; title?: Json; requires: { fields: string[] };
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true;
  deal_key: Did; pay_to: ShieldedAddress;
  /** Until when the payment must be in the network: later the reserve is given up. */
  pay_by?: string;
}
export interface StayPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }

// ---------- arbiter (required) ----------

export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
export function drawArbiter(input: { lists: Did[][]; caps: ArbiterFeeCap[]; fees: Map<Did, number>; seed: string }): { pool: Did[]; pick: Did | null } {
  const pool = commonArbiters(...input.lists);
  const eligible = pool.filter(d => input.fees.has(d) && input.caps.every(c => input.fees.get(d)! <= c.max));
  return { pool, pick: pickArbiter(eligible, input.seed) };
}
export function checkStayArbiter(offer: Offer, myQuote: Quote, mine: Did[]): number {
  const t = offer.terms as Record<string, Json>, qt = myQuote.terms as unknown as HostQuoteTerms;
  const fees = new Map<Did, number>();
  for (const q of (t.arbiter_quotes ?? []) as unknown as Quote[]) {
    const v = verifyQuote(q, { to: offer.author });
    if (!v.ok) throw new Error(`arbiter quote: ${v.errors.join('; ')}`);
    if (fees.has(q.issuer)) throw new Error('two quotes from one arbiter');
    fees.set(q.issuer, arbiterQuoteFee(q));
  }
  const { pool, pick } = drawArbiter({ lists: [qt.arbiters, (t.arbiter_pool ?? []) as Did[]], caps: [qt.arbiter_fee_cap, (t.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as ArbiterFeeCap], fees, seed: myQuote.id });
  if (pool.some(d => !fees.has(d))) throw new Error('quotes from all common arbiters are required');
  if (!pick) throw new Error('we do not host without an arbiter, and there is no suitable common one');
  if (offer.roles.arbiter !== pick) throw new Error('the arbiter must be drawn by lot among the common ones');
  if (!mine.includes(pick)) throw new Error('the arbiter is not on our list');
  return fees.get(pick)!;
}
