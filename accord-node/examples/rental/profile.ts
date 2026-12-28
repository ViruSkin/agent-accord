// Profile rental/v0 (accord-protocol/spec/domains/rental): payment plan, handover and return acts, vehicle passport,
// arbiter draw. The same for both sides: copies in accord-node/examples/rental and accord-agent/examples/rental. ADR 0013
import { arbiterQuoteFee, hashId, sumsAbout, verifyCredentialBundle, commonArbiters, pickArbiter, verifyQuote, canonicalBytes, toB64u,
  type Did, type Json, type TrustView, type Offer, type Quote, type ArbiterFeeCap, type Credential, type Disclosure } from 'accord-core';
import type { PlanPublic, ShieldedAddress, SumOpening } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'rental/v0';
/** Plan payouts: payment for the days to the owner, from the renter's deposit to the owner (surcharge, no return, damage), the arbiter's fee. */
export const PAYOUT = { rent: 0, deposit: 1, arbiter: 2 } as const;

export interface Money { amount: number; currency: string }
export interface Geo { lat_e6: number; lon_e6: number }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/** Plan terms (from the payment lock): hand over no later than, return no later than (term + a day of grace), claim after return. */
export interface PlanParams { handover_ms: number; return_ms: number; claim_ms: number; day_ms: number;
  /** Rental extension (ADR 0043): how much longer the vehicle may be kept by the shared fact `extended`. Absent — no extension. */
  extend_ms?: number }
export const DAY_MS = 86_400_000;

export function rentalPlan(p: PlanParams): PlanPublic {
  const handed = { cosigned: { fact: 'handed', by: 'owner', with: 'renter', near: true } };
  const returned = { cosigned: { fact: 'returned', by: 'owner', with: 'renter', near: true } };
  const disputed = { any: [{ fact: 'disputed', by: 'renter' }, { fact: 'disputed', by: 'owner' }] };
  // no return applies only to what was handed over: without a confirmed handover "not handed over" applies (everything back)
  // extended (both sides signed the same `extended`) — no return comes no earlier than return_ms + extend_ms
  const extended = { agree: { fact: 'extended', by: ['renter', 'owner'] } };
  const lost = (ms: number) => ({ all: [{ deadline: { ms } }, handed, { not: returned }, { not: disputed }] });
  const noReturn = p.extend_ms ? { any: [{ all: [lost(p.return_ms), { not: extended }] }, lost(p.return_ms + p.extend_ms)] } : lost(p.return_ms);
  // post-return fine (ADR 0043): the claim `fine` with the authority's document; the renter admits it — `fine_settled` with a hidden amount
  const fined = { fact: 'fine', by: 'owner' }, settled = { all: [returned, { fact: 'fine_settled', by: 'renter' }, { not: disputed }] };
  const calm = { all: [returned, { after: { fact: 'returned', by: 'owner', ms: p.claim_ms } }, { not: { fact: 'damage', by: 'owner' } }, { not: fined }, { not: disputed }] };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  return {
    payer: 'renter',
    payouts: [
      // payment for the actual days — by the return act (no more than locked, the rest to the renter)
      { to: 'owner', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'rent' }, { fact: 'returned', by: 'owner', field: 'rent' }], release: { any: [returned, noReturn, ruling] } },
      // from the deposit: surcharge for lateness by the return act (usually 0); no return — all of it; damage — by the arbiter's ruling
      { to: 'owner', from_deposit: 'renter', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'deposit' }, { fact: 'fine_settled', by: 'renter', field: 'deposit' }, { fact: 'returned', by: 'owner', field: 'overtime' }], release: { any: [calm, settled, noReturn, ruling] } },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { any: [calm, settled, noReturn] } },
    ],
    refund_all: { any: [{ all: [{ deadline: { ms: p.handover_ms } }, { not: handed }] }, { all: [{ fact: 'cancel', by: 'renter' }, { not: handed }] }] },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

// ---------- acts ----------

/** Handover or return act: photo hashes, mileage, fuel; at return — days, payment and surcharge. The act hash is in the fact and in the renter's signature. */
export interface Act {
  kind: 'handover' | 'return'; plate: string; photos: string[]; odometer_km: number; fuel_pct: number; at: string;
  days_used?: number; rent?: number; overtime?: number;
  /** Hidden amounts that go to the network with the return fact: the hash and its opening. */
  sums?: { rent: SumOpening; overtime: SumOpening };
}
/** Act hash; for an act with amounts — together with their hashes: the renter's signature also covers what goes to the network (ADR 0107). */
export const actHash = (a: Act): string => a.sums ? sumsAbout(actId(a), Object.fromEntries(Object.entries(a.sums).map(([k, s]) => [k, s.cm]))) : actId(a);
export const actId = (a: Act): string => hashId(a as unknown as Json);

/** Amount by the return act: each started day — at the price; beyond the declared ones — a surcharge from the deposit. */
export function returnAmounts(o: { handed_at: string; returned_at: string; days: number; per_day: number; day_ms: number }) {
  const used = Math.max(1, Math.ceil((Date.parse(o.returned_at) - Date.parse(o.handed_at)) / o.day_ms));
  return { days_used: used, rent: Math.min(used, o.days) * o.per_day, overtime: Math.max(0, used - o.days) * o.per_day };
}

// ---------- vehicle passport ----------

/** Vehicle passport: kind vehicle for the vehicle's own key, the keeper is the owner in the deal, the inspection has not expired. */
export function checkUnit(bundle: unknown, o: { owner: Did; view: TrustView; now?: Date }): { ok: true; claims: Record<string, Json>; unit: Did; anchor: string } | { ok: false; errors: string[] } {
  const b = bundle as BundleT;
  const subject = b?.credential?.subject;
  if (!subject) return { ok: false, errors: ['no vehicle passport'] };
  const v = verifyCredentialBundle(bundle, subject, o.view, { now: o.now ?? new Date() });
  if (!v.ok) return v;
  if (v.credential.kind !== 'vehicle') return { ok: false, errors: ['not a vehicle passport'] };
  const c = v.claims;
  if (c.keeper !== o.owner) return { ok: false, errors: ['the vehicle does not belong to this owner'] };
  if (typeof c.plate !== 'string' || typeof c.anchor !== 'string' || (c.category !== 'A' && c.category !== 'B')) return { ok: false, errors: ['plate, category and anchor are required'] };
  if (typeof c.inspection_until !== 'string' || Date.parse(c.inspection_until) <= (o.now ?? new Date()).getTime()) return { ok: false, errors: ['the inspection has expired'] };
  return { ok: true, claims: c, unit: subject, anchor: c.anchor };
}

// ---------- owner's quote ----------

/** Price per day, total for the days and the deposit — sealed for the renter and the owner (price). */
export interface OwnerQuoteTerms {
  plate: string; from: string; days: number; price: Json; unit: BundleT; plan: PlanParams;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true;
  deal_key: Did; pay_to: ShieldedAddress;
  /** Until when the payment must be in the network: later the reserve is given up. */
  pay_by?: string;
}
export interface PricePart { per_day: Money; total: Money; deposit: Money }
export interface RentalPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }

// ---------- arbiter (required) ----------

export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
export const arbiterSeed = (plate: string, ownerQuote: string) => `${plate}|${ownerQuote}`;
export function drawArbiter(input: { lists: Did[][]; caps: ArbiterFeeCap[]; fees: Map<Did, number>; seed: string }): { pool: Did[]; pick: Did | null } {
  const pool = commonArbiters(...input.lists);
  const eligible = pool.filter(d => input.fees.has(d) && input.caps.every(c => input.fees.get(d)! <= c.max));
  return { pool, pick: pickArbiter(eligible, input.seed) };
}
/** The owner checks the arbiter: quotes of all common ones are attached, the one given by the lot is chosen. Returns the fee. */
export function checkRentalArbiter(offer: Offer, ownerQuote: Quote, mine: Did[]): number {
  const t = offer.terms as Record<string, Json>, qt = ownerQuote.terms as unknown as OwnerQuoteTerms;
  const fees = new Map<Did, number>();
  for (const q of (t.arbiter_quotes ?? []) as unknown as Quote[]) {
    const v = verifyQuote(q, { to: offer.author });
    if (!v.ok) throw new Error(`arbiter quote: ${v.errors.join('; ')}`);
    if (fees.has(q.issuer)) throw new Error('two quotes from one arbiter');
    fees.set(q.issuer, arbiterQuoteFee(q));
  }
  const { pool, pick } = drawArbiter({ lists: [qt.arbiters, (t.arbiter_pool ?? []) as Did[]], caps: [qt.arbiter_fee_cap, (t.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as ArbiterFeeCap], fees, seed: arbiterSeed(qt.plate, ownerQuote.id) });
  if (pool.some(d => !fees.has(d))) throw new Error('quotes from all common arbiters are required');
  if (!pick) throw new Error('we do not rent out without an arbiter, and there is no suitable common one');
  if (offer.roles.arbiter !== pick) throw new Error('the arbiter must be drawn by lot among the common ones');
  if (!mine.includes(pick)) throw new Error('the arbiter is not on our list');
  return fees.get(pick)!;
}
