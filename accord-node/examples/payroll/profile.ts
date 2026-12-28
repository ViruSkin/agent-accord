// Profile payroll/v0 (accord-protocol/spec/domains/payroll, ADR 0123): wages. A contract without an end date holds the terms; each
// period is a separate deal under it: the employer locks the whole pay at the START of the period, the network releases it on the payday —
// nobody can delay it. The tax is withheld at the payout (ADR 0099). A part of the pay may come in shares: the worker chooses how much, the
// price is the last signed result of a call auction (ADR 0092). Both sides compute the pay by the same rule (payOf).
// The same for both sides: copies in accord-node/examples/payroll and accord-agent/examples/payroll.
import { canonicalBytes, toB64u, verifyCallResult, parseTime, type ArbiterFeeCap, type CallResult, type Cond, type Credential, type Did, type Disclosure, type Json } from 'accord-core';
import { assetField, condCommitment, fieldOf, hex, taxTerms, taxTermsCm, type PlanPublic, type ShieldedAddress, type TaxTerms } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'payroll/v0';
export const MT_NOTICE = 'payroll.notice', MT_LEAVE = 'payroll.leave';
export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
export interface Money { amount: number; currency: string }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/** A part of the pay in shares: which security, whose auction gives the price, the largest share of the salary, how old the price may be. */
export interface ShareRule { asset: string; venue: Did; max_bp: number; price_age_ms: number }
/**
 * The contract terms in the employer's quote. No end date: the work goes on until a notice. The salary is sealed for the two of them.
 * Leave: leave_days a year of periods_per_year periods; a day is worth salary / period_days.
 */
export interface JobTerms {
  position: string; from: string; period_ms: number; salary: Json;
  advance_bp: number; leave_days: number; periods_per_year: number; period_days: number;
  notice_periods: number; severance_periods: number;
  shares?: ShareRule;
}
export const periodStart = (t: JobTerms, k: number) => Date.parse(t.from) + k * t.period_ms;
export const payday = (t: JobTerms, k: number) => periodStart(t, k + 1);
export const advanceAt = (t: JobTerms, k: number) => periodStart(t, k) + Math.floor(t.period_ms / 2);
export const periodAt = (t: JobTerms, at: number) => Math.max(0, Math.floor((at - Date.parse(t.from)) / t.period_ms));
/** The last period of work after a notice given at this moment. locked — the last period whose pay is locked already: the final pay needs a later one. */
export const lastAfter = (t: JobTerms, at: number, locked = -1) => Math.max(periodAt(t, at) + t.notice_periods, locked + 1);
/** Days of paid leave earned by the end of period k. */
export const leaveEarned = (t: JobTerms, k: number) => Math.floor(t.leave_days * (k + 1) / t.periods_per_year);
export const dayRate = (t: JobTerms, salary: number) => Math.floor(salary / t.period_days);

export function jobErrors(t: JobTerms): string[] {
  const int = (x: unknown, min: number, max: number) => Number.isSafeInteger(x) && (x as number) >= min && (x as number) <= max, e: string[] = [];
  if (typeof t?.position !== 'string' || parseTime(t.from) === null || !int(t.period_ms, 1, 400 * 86_400_000)) e.push('position, start and period are required');
  if (!int(t.advance_bp, 0, 9_000)) e.push('the advance is no more than 90%');
  if (!int(t.leave_days, 0, 366) || !int(t.periods_per_year, 1, 366) || !int(t.period_days, 1, 366)) e.push('leave: wrong numbers');
  if (!int(t.notice_periods, 1, 12) || !int(t.severance_periods, 0, 36)) e.push('notice and severance: wrong numbers');
  if (t.shares && (!int(t.shares.max_bp, 1, 9_000) || !int(t.shares.price_age_ms, 1, 366 * 86_400_000))) e.push('shares are no more than 90% of the salary');
  return e;
}

/** How the work ends: who gave the notice, when, and the last period. */
export interface Ending { by: 'employee' | 'employer'; at: string; period: number }
/** The pay for one period, sealed for the two of them. salary — paid on the payday, advance — in the middle of the period, both in money. */
export interface PayPart {
  currency: string; salary: number; advance: number; bonus: number;
  leave_used: number; leave_paid: number; severance: number;
  shares?: { asset: string; units: number; price: CallResult; salt: string };
}
export interface PayInput { salary: Money; period: number; shares_bp: number; leave_used: number; bonus: number; ending?: Ending; price?: CallResult; salt?: string }

/**
 * The pay by the contract — the same computation on both sides. Shares are bought out of the salary at the auction price, whole units only, the
 * remainder stays in money. In the last period: unused leave, and severance if it was the employer who ended the work.
 */
export function payOf(t: JobTerms, o: PayInput): PayPart {
  const last = o.ending?.period === o.period;
  const leave_paid = last ? Math.max(0, leaveEarned(t, o.period) - o.leave_used) * dayRate(t, o.salary.amount) : 0;
  const severance = last && o.ending!.by === 'employer' ? t.severance_periods * o.salary.amount : 0;
  const units = t.shares && o.price?.price ? Math.floor(Math.floor(o.salary.amount * o.shares_bp / 10_000) / o.price.price) : 0;
  const money = o.salary.amount - units * (o.price?.price ?? 0), advance = Math.floor(money * t.advance_bp / 10_000);
  return { currency: o.salary.currency, salary: money - advance + o.bonus + leave_paid + severance, advance, bonus: o.bonus, leave_used: o.leave_used, leave_paid, severance,
    ...(units ? { shares: { asset: t.shares!.asset, units, price: o.price!, salt: o.salt! } } : {}) };
}
/** The price of the shares: the result is signed by the venue of the contract, recomputed, for this security and currency, and recent. */
export function priceErrors(r: ShareRule, currency: string, price: unknown, now = Date.now()): string[] {
  const p = price as CallResult, v = verifyCallResult(price, { organizer: r.venue, market: p?.market });
  if (!v.ok) return v.errors;
  if (p.asset !== r.asset || p.currency !== currency) return ['the price is of another security or in another currency'];
  if (!p.price) return ['the auction gave no price'];
  const age = now - Date.parse(p.closed_at);
  return age > r.price_age_ms || age < -60_000 ? ['the price of the shares is out of date'] : [];
}

// ---------- the deal of one period ----------

export const PAYOUT = { salary: 0, arbiter: 1 } as const;
/** Where the optional payouts are in the plan. */
export const payoutsOf = (p: { advance: number; shares?: unknown }) => ({ ...PAYOUT, advance: p.advance ? 2 : -1, shares: p.shares ? (p.advance ? 3 : 2) : -1 });
/** The hidden condition of the deposit in shares: this many of this security; the network checks it and sees neither. */
export const sharesCommit = (s: { asset: string; units: number; salt: string }) => hex(condCommitment(BigInt(s.units), assetField(s.asset), BigInt(s.salt)));

/** The kind of tax on every part of the pay (ADR 0135): both sides have the same terms. */
export const payTax = (t: JobTerms, k: number, p: PayPart): TaxTerms => taxTerms('wages', hex(fieldOf(canonicalBytes({ t, k, p } as unknown as Json))));
/**
 * The payer is the employer, and nothing here depends on it any more: the payday comes by the network's clock. Only the worker can lower
 * the amount (the fact `less`: unpaid days). A dispute of either side before the payday stops the payout until the arbiter's ruling.
 */
export function payPlan(t: JobTerms, k: number, p: PayPart): PlanPublic {
  const disputed: Cond = { any: [{ fact: 'disputed', by: 'employee' }, { fact: 'disputed', by: 'employer' }] }, ruling: Cond = { fact: 'ruling', by: 'arbiter' };
  const due: Cond = { all: [{ time: { at: payday(t, k) } }, { not: disputed }] };
  const from = (field: string) => [{ fact: 'ruling', by: 'arbiter', field }, { fact: 'less', by: 'employee', field }];
  const secured: Cond | null = p.shares ? { deposited: { by: 'employer', min: 1, commit: sharesCommit(p.shares) } } : null;
  const tax = taxTermsCm(payTax(t, k, p));
  return {
    payer: 'employer',
    payouts: [
      { to: 'employee', tax, amount_from: from('salary'), release: { any: [due, ruling] } },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: due },
      ...(p.advance ? [{ to: 'employee', tax, amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'advance' }], release: { any: [{ all: [{ time: { at: advanceAt(t, k) } }, { not: disputed }] }, ruling] } }] : []),
      ...(secured ? [{ to: 'employee', tax, from_deposit: 'employer', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'shares' }], release: { any: [{ all: [due, secured] }, ruling] }, cancel: { all: [due, { not: secured }] } }] : []),
    ],
    refund_all: { fact: 'waive', by: 'employee' },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as unknown as PlanPublic;
}
export const sameJson = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** The employer's quote for a period. */
export interface PeriodTerms {
  contract: string; period: number; pay: Json; ending?: Ending;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true;
  deal_key: Did; pay_to: ShieldedAddress;
}
export interface PayrollPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
