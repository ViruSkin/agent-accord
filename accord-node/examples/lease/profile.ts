// Profile lease/v0 (accord-protocol/spec/domains/lease): renting a home for months. An agreement for the whole term — payment for the first
// month and a deposit in escrow, check-in and move-out acts; each following month is a separate payment under the agreement: the tenant's agent
// pays by itself, by a one-shot trigger on the payment day (spec 05 §Recurring payments). The right to let is a title document
// from the registry. The same for both sides: copies in accord-node/examples/lease and accord-agent/examples/lease. ADR 0037
import { arbiterQuoteFee, hashId, sumsAbout, commonArbiters, pickArbiter, verifyQuote, canonicalBytes, toB64u, verifyDocumentPresentation,
  type Did, type Json, type Offer, type Quote, type ArbiterFeeCap, type Credential, type Disclosure, type TrustView, type DocumentPresentation } from 'accord-core';
import type { PlanPublic, ShieldedAddress, SumOpening } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'lease/v0';
export const MAX_MONTHS = 24;
/** Title document: issued by the property registry, the holder is the landlord. */
/** The title document is shared by spheres (ADR 0078). */
export const TITLE_TYPE = 'property.title';
/** Agreement payouts: payment for the first month, from the tenant's deposit to the landlord (debt, damage, abandoned home), the arbiter's fee. */
export const PAYOUT = { rent: 0, deposit: 1, arbiter: 2 } as const;
export interface Money { amount: number; currency: string }
export interface Geo { lat_e6: number; lon_e6: number }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/**
 * Terms (from the payment lock): check in no later than checkin_ms; a month is period_ms; claim — claim_ms after move-out;
 * the home is abandoned — end_grace_ms after the end of the term without a move-out act.
 */
export interface LeaseTiming { checkin_ms: number; period_ms: number; claim_ms: number; end_grace_ms: number }

/** Agreement plan. The deposit goes to the landlord only by the move-out act (debt and damage signed by the tenant), by the arbiter's ruling or if the home is abandoned. */
export function leasePlan(months: number, t: LeaseTiming): PlanPublic {
  const checkedIn = { cosigned: { fact: 'checked_in', by: 'landlord', with: 'tenant', near: true } };
  const movedOut = { cosigned: { fact: 'moved_out', by: 'landlord', with: 'tenant', near: true } };
  const disputed = { any: [{ fact: 'disputed', by: 'tenant' }, { fact: 'disputed', by: 'landlord' }] };
  const calm = { all: [movedOut, { after: { fact: 'moved_out', by: 'landlord', ms: t.claim_ms } }, { not: disputed }] };
  const abandoned = { all: [{ deadline: { ms: t.checkin_ms + months * t.period_ms + t.end_grace_ms } }, checkedIn, { not: movedOut }, { not: disputed }] };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  return {
    payer: 'tenant',
    payouts: [
      // the first month — to the landlord when the tenant has checked in (a meeting under the check-in act)
      { to: 'landlord', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'rent' }], release: { any: [checkedIn, ruling] } },
      // from the deposit: debt and damage by the move-out act (usually 0); abandoned home — all of it; otherwise — by the arbiter's ruling
      { to: 'landlord', from_deposit: 'tenant', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'deposit' }, { fact: 'moved_out', by: 'landlord', field: 'deduction' }], release: { any: [calm, abandoned, ruling] } },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { any: [calm, abandoned] } },
    ],
    refund_all: { all: [{ not: checkedIn }, { not: disputed }, { any: [{ deadline: { ms: t.checkin_ms } }, { fact: 'cancel', by: 'tenant' }] }] },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}

/**
 * Monthly payment plan: the money goes to the landlord right at the lock, nothing depends on the landlord. The payment is a separate deal
 * that refers to the agreement (terms.lease, terms.month): a receipt for that month signed by the landlord.
 */
export function monthPlan(): PlanPublic {
  return { payer: 'tenant', payouts: [{ to: 'landlord', release: { deadline: { ms: 0 } } }], refund_all: { fact: 'refund', by: 'landlord' } } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));
/** When to pay month k (from zero; month 0 is paid at conclusion). */
export const dueAt = (from: string, t: LeaseTiming, k: number) => Date.parse(from) + k * t.period_ms;
/** Move-out notice — the tenant's fact `notice` in the network; the time comes from the signed fact. */
export const noticeAt = (facts: { event: string; role: string; at: string }[]) => facts.find(f => f.event === 'notice' && f.role === 'tenant')?.at ?? null;

// ---------- acts ----------

/** Check-in or move-out act: photo hashes, meters, keys; at move-out — how many months were started and paid, debt, damage. */
export interface Act {
  kind: 'checkin' | 'moveout'; unit: string; photos: string[]; meters: Record<string, number>; keys: number; at: string;
  months_due?: number; months_paid?: number; debt?: number; damage?: number; damage_note?: string;
  /** The hidden amount kept from the deposit that goes to the network with the move-out fact: the hash and its opening. */
  sums?: { deduction: SumOpening };
}
/** Act hash; for a move-out act — together with the hash of the kept amount: the tenant's signature also covers what goes to the network (ADR 0107). */
export const actHash = (a: Act): string => a.sums ? sumsAbout(actId(a), Object.fromEntries(Object.entries(a.sums).map(([k, s]) => [k, s.cm]))) : actId(a);
export const actId = (a: Act): string => hashId(a as unknown as Json);
/**
 * Early move-out (ADR 0042) — the landlord's rules in the quote: give notice notice_ms ahead (the tenant's fact `notice` in the network);
 * without notice — a penalty of penalty_months months. No rules — only the started months are paid.
 */
export interface EarlyExit { notice_ms: number; penalty_months: number }
/**
 * Debt at move-out: each started month of the term — at the price; for an early move-out under the landlord's rules — the months until the end of
 * the notice or the penalty; no more than the agreement term. Already paid months are subtracted.
 */
export function moveoutDebt(o: { from: string; at: string; months: number; period_ms: number; paid: number; rent: number; early?: EarlyExit; notice_at?: string | null }) {
  const span = (t: number) => Math.ceil((t - Date.parse(o.from)) / o.period_ms);
  const started = Math.min(o.months, Math.max(1, span(Date.parse(o.at))));
  const due = !o.early || started >= o.months ? started
    : o.notice_at ? Math.min(o.months, Math.max(started, span(Date.parse(o.notice_at) + o.early.notice_ms)))
    : Math.min(o.months, started + o.early.penalty_months);
  return { months_due: due, months_paid: o.paid, debt: Math.max(0, due - o.paid) * o.rent };
}

// ---------- right to let ----------

/** Title document: signed by the property registry (an organization with title_registry), the holder is the landlord, for this home. */
export function checkTitle(title: unknown, o: { landlord: Did; unit: string; view: TrustView; now?: Date }): { ok: true; address: string } | { ok: false; errors: string[] } {
  const v = verifyDocumentPresentation(title, o.landlord, o.view, o.now ? { now: o.now } : {});
  if (!v.ok) return v;
  if (v.document.type !== TITLE_TYPE) return { ok: false, errors: ['this is not a title document'] };
  if (!v.signers.some(s => s.kind === 'organization' && s.claims.title_registry === true)) return { ok: false, errors: ['the document is not signed by a property registry'] };
  if (v.fields.property !== o.unit) return { ok: false, errors: ['the document is for another home'] };
  return { ok: true, address: String(v.fields.description) };
}

// ---------- landlord quotes ----------

/** Agreement: the monthly price and the deposit are sealed for the tenant and the landlord (price); the right to let — title. */
export interface LandlordQuoteTerms {
  unit: string; from: string; months: number; price: Json; timing: LeaseTiming; title: DocumentPresentation;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true;
  deal_key: Did; pay_to: ShieldedAddress;
  /** Until when the payment must be in the network: later the reserve is given up. */
  pay_by?: string;
  /** Early move-out rules — signed in the quote. */
  early_exit?: EarlyExit;
  /** Renewal (ADR 0042): a new agreement of the same tenant for the same home, it starts when the previous one ends. */
  renew_of?: string;
  /** From an auction (ADR 0084): the lot; the monthly price is the winner's bid, their bid deposit is credited to the first month (price.credit). */
  auction?: string;
}
/** Payment for month k under a lease agreement. */
export interface MonthQuoteTerms { lease: string; month: number; deal_key: Did; pay_to: ShieldedAddress }
/** credit — the auction bid deposit credited to the first month: rent − credit is locked at conclusion. */
export interface PricePart { rent: Money; deposit: Money; credit?: Money }
/** How much is locked for the first month at conclusion. */
export const firstRent = (p: PricePart) => p.rent.amount - (p.credit?.amount ?? 0);
export interface LeasePayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }

// ---------- arbiter (required) ----------

export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
export function drawArbiter(input: { lists: Did[][]; caps: ArbiterFeeCap[]; fees: Map<Did, number>; seed: string }): { pool: Did[]; pick: Did | null } {
  const pool = commonArbiters(...input.lists);
  const eligible = pool.filter(d => input.fees.has(d) && input.caps.every(c => input.fees.get(d)! <= c.max));
  return { pool, pick: pickArbiter(eligible, input.seed) };
}
export function checkLeaseArbiter(offer: Offer, myQuote: Quote, mine: Did[]): number {
  const t = offer.terms as Record<string, Json>, qt = myQuote.terms as unknown as LandlordQuoteTerms;
  const fees = new Map<Did, number>();
  for (const q of (t.arbiter_quotes ?? []) as unknown as Quote[]) {
    const v = verifyQuote(q, { to: offer.author });
    if (!v.ok) throw new Error(`arbiter quote: ${v.errors.join('; ')}`);
    if (fees.has(q.issuer)) throw new Error('two quotes from one arbiter');
    fees.set(q.issuer, arbiterQuoteFee(q));
  }
  const { pool, pick } = drawArbiter({ lists: [qt.arbiters, (t.arbiter_pool ?? []) as Did[]], caps: [qt.arbiter_fee_cap, (t.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as ArbiterFeeCap], fees, seed: myQuote.id });
  if (pool.some(d => !fees.has(d))) throw new Error('quotes from all common arbiters are required');
  if (!pick) throw new Error('we do not let without an arbiter, and there is no suitable common one');
  if (offer.roles.arbiter !== pick) throw new Error('the arbiter must be drawn by lot among the common ones');
  if (!mine.includes(pick)) throw new Error('the arbiter is not on our list');
  return fees.get(pick)!;
}
