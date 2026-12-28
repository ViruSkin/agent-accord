// Earnest money and preliminary agreement — a common plan rule (spec 05 §Earnest money, ADR 0079). A sphere profile
// builds its ordinary plan, and this helper turns it into a preliminary agreement: at opening the payer locks only the
// earnest money and pays in the rest as a deposit by the deadline; the earnest recipient pays in a counter-earnest.
// Whoever backs out loses it. The core does not know spheres: the profile names what counts as performance, refusal
// through the recipient's fault and "nobody's fault".
import type { Cond, AmountSource } from './fulfillment.ts';

export interface EarnestPayout { to: string; release: Cond; cancel?: Cond; from_deposit?: string; from_deposits?: boolean; amount_from?: AmountSource | AmountSource[] }
export interface EarnestPlanShape { payer: string; payouts: EarnestPayout[]; refund_all: Cond; dispute_event?: string; forfeit_from?: AmountSource }

export interface EarnestTerms {
  /** The role that gets the earnest money (its payout in the main plan credits it to the price). */
  to: string;
  /** Deadline for paying the rest and deadline for the counter-earnest — from locking the earnest money. */
  due_ms: number; counter_ms: number;
  /** The rest — the sum of the payer's payouts in the main plan minus the earnest money; the counter-earnest. */
  rest: number; counter: number;
  /** Performed for the earnest recipient — the main plan condition by which it gets its payout (without an arbiter's ruling). */
  success: Cond;
  /** Fell through with nobody at fault (an agency's refusal etc.). */
  void?: Cond;
  /** Refusal through the recipient's fault as named by the profile (besides its withdraw fact). */
  fault?: Cond;
}
/** Facts of the rule: a party backs out before the rest is paid; consent to part ways (agree of both parties). */
export const EARNEST_WITHDRAW = 'withdraw';
export const EARNEST_RELEASE = 'release';

/** Shift all deadlines of a condition: the main plan starts no later than the deadline for paying the rest. */
export function shiftDeadlines(c: Cond, ms: number): Cond {
  if ('deadline' in c) return { deadline: { ms: c.deadline.ms + ms } };
  if ('all' in c) return { all: c.all.map(x => shiftDeadlines(x, ms)) };
  if ('any' in c) return { any: c.any.map(x => shiftDeadlines(x, ms)) };
  if ('not' in c) return { not: shiftDeadlines(c.not, ms) };
  return c;
}

/** Numbers of the earnest payouts in the withEarnest plan: after the payouts of the main plan. */
export const earnestPayouts = (mainPayouts: number) => ({ earnest: mainPayouts, counter: mainPayouts + 1 });

export function earnestTermsErrors(t: EarnestTerms): string[] {
  const out: string[] = [];
  for (const k of ['due_ms', 'counter_ms', 'rest', 'counter'] as const) if (!Number.isSafeInteger(t[k]) || t[k] <= 0) out.push(`${k}: an integer > 0`);
  if (t.counter_ms >= t.due_ms) out.push('the counter-earnest must come before the deadline for paying the rest');
  return out;
}

/**
 * A preliminary agreement from the sphere's plan. The payer's payouts in the main plan come from its deposit (it pays
 * in the rest by the deadline), deadlines are shifted by due_ms; added are the earnest money (locked at opening) and
 * the counter-earnest (from the recipient's deposit). Both parties and the network get the same plan — they compare it
 * byte by byte, as usual.
 */
export function withEarnest<P extends EarnestPlanShape>(plan: P, t: EarnestTerms): P {
  const errs = earnestTermsErrors(t);
  if (errs.length) throw new Error(`earnest money: ${errs.join('; ')}`);
  const X = plan.payer, R = t.to, sh = (c: Cond) => shiftDeadlines(c, t.due_ms);
  const paid: Cond = { deposited: { by: X, min: t.rest } };
  const counterIn: Cond = { deposited: { by: R, min: t.counter } };
  const withdrew = (r: string): Cond => ({ fact: EARNEST_WITHDRAW, by: r });
  const rOut: Cond = { all: [counterIn, { any: [{ all: [withdrew(R), { not: paid }] }, ...(t.fault ? [sh(t.fault)] : [])] }] };
  const xOut: Cond = { all: [counterIn, { not: paid }, { not: { all: [withdrew(R), { not: paid }] } }, { any: [withdrew(X), { deadline: { ms: t.due_ms } }] }] };
  const voided: Cond = { any: [{ all: [{ deadline: { ms: t.counter_ms } }, { not: counterIn }] }, { agree: { fact: EARNEST_RELEASE, by: [X, R] } }, ...(t.void ? [sh(t.void)] : [])] };
  const ended: Cond = { any: [xOut, rOut, voided] };
  const disputed: Cond | null = plan.dispute_event ? { any: [{ fact: plan.dispute_event, by: X }, { fact: plan.dispute_event, by: R }] } : null;
  const ruling: Cond | null = plan.forfeit_from ? { fact: plan.forfeit_from.fact, by: plan.forfeit_from.by } : null;
  const field = (f: string) => plan.forfeit_from ? { amount_from: [{ fact: plan.forfeit_from.fact, by: plan.forfeit_from.by, field: f }] } : {};
  const or = (...cs: (Cond | null | undefined)[]): Cond => { const xs = cs.filter((c): c is Cond => !!c); return xs.length === 1 ? xs[0]! : { any: xs }; };

  const main = plan.payouts.map(p => {
    const release = sh(p.release), cancel = p.cancel ? sh(p.cancel) : null;
    if (p.from_deposits) return { ...p, release, cancel: or(cancel, disputed ? { all: [{ not: disputed }, ended] } : ended) };
    const own = !p.from_deposit;
    return { ...p, ...(own ? { from_deposit: X } : {}), release, cancel: or(cancel, ended) };
  });
  const success = sh(t.success);
  return {
    ...plan,
    // the main plan's "everything back" applies only after the rest is paid: before that the earnest rules decide the
    // outcome
    refund_all: or({ all: [sh(plan.refund_all), paid] }, voided),
    payouts: [
      ...main,
      // earnest money goes to the recipient: the payer backed out or it is performed (credited to the price); back —
      // the recipient backed out, nobody at fault
      { to: R, ...field('earnest'), release: or(xOut, success, ruling), cancel: or(rOut, voided) },
      // counter-earnest goes to the payer if the recipient backed out; otherwise it returns to the recipient
      { to: X, from_deposit: R, ...field('counter'), release: or(rOut, ruling), cancel: or(xOut, success, voided) },
    ],
  } as P;
}
