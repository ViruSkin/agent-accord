// Profile credit/v0 (accord-protocol/spec/domains/credit): a loan against collateral with scheduled repayment (ADR 0101). One
// network deal: the borrower locks the collateral as a line to the lender; the lender deposits the loan amount as a line to the borrower —
// with a hidden condition; the borrower deposits each installment into the same deal — also with a hidden condition of its number.
// The network decides everything by the plan: the loan amount goes to the borrower as soon as it is deposited; an installment — to the lender as soon as it is deposited; all
// installments deposited — the collateral goes back to the borrower; an installment not deposited by its due time plus grace — the collateral goes to the lender. The plan holds
// neither amounts nor currencies.
// The same for both sides: copies in accord-node/examples/lender and accord-agent/examples/credit.
import { canonicalBytes, toB64u, type Did, type Json, type Cond } from 'accord-core';
import { condCommitment, assetField, hex, unhex, type PlanPublic, type ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'credit/v0';
/** Registry claim in the lender's passport: a lending license. */
export const LENDER_CLAIM = 'lender_license';
export interface Money { amount: number; currency: string }

/** Payout numbers: 0 — the collateral (to the lender on default), 1 — the loan amount to the borrower, 2 + k — installment k to the lender. */
export const PAYOUT = { collateral: 0, principal: 1, installment: (k: number) => 2 + k } as const;
/** One loan never has more installments than this: with the collateral and the loan amount they fit into one plan of the network (spec 05 §Network). */
export const MAX_INSTALLMENTS = 36;

/** Hidden deposit condition: at least amount in the currency currency; the salt comes from the quote. */
export const creditCommit = (m: Money, salt: string): string => hex(condCommitment(BigInt(m.amount), assetField(m.currency), unhex(salt)));

/** Schedule: installments in order, the period between due times, the grace after the due time, the term for depositing the loan amount. */
export interface Schedule { installments: number[]; period_ms: number; grace_ms: number; fund_ms: number }

/** Loan plan: conditions rest only on hidden deposit conditions and terms from the collateral lock. */
export function creditPlan(s: Schedule, commits: { principal: string; installments: string[] }): PlanPublic {
  const funded: Cond = { deposited: { by: 'lender', min: 1, commit: commits.principal } };
  const paid = (k: number): Cond => ({ deposited: { by: 'borrower', min: 1, commit: commits.installments[k]! } });
  const missed: Cond[] = commits.installments.map((_, k) => ({ all: [{ deadline: { ms: (k + 1) * s.period_ms + s.grace_ms } }, { not: paid(k) }] }));
  return { payer: 'borrower',
    payouts: [
      { to: 'lender', release: { all: [funded, { any: missed }] }, cancel: { all: commits.installments.map((_, k) => paid(k)) } },
      { to: 'borrower', from_deposit: 'lender', release: funded },
      // the collateral is claimed — the unpaid installments are no longer needed: the payouts are cancelled, the deal closes
      ...commits.installments.map((_, k) => ({ to: 'lender', from_deposit: 'borrower', release: paid(k), cancel: { payout: { n: PAYOUT.collateral, is: 'released' } } satisfies Cond as Cond })),
    ],
    refund_all: { all: [{ deadline: { ms: s.fund_ms } }, { not: funded }] } };
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Lender's quote: amount, collateral, schedule, condition salts, passport with the license, deal key and address. */
export interface CreditQuoteTerms {
  principal: Money; collateral: Money; schedule: Schedule;
  /** Rate for the whole term in basis points: sum of installments = loan amount × (1 + rate_bp / 10⁴). */
  rate_bp: number;
  salts: { principal: string; installments: string[] };
  credential: Json;
  deal_key: Did; pay_to: ShieldedAddress;
}
export interface CreditPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
/** Hidden conditions of the quote — by its salts. */
export const commitsOf = (t: CreditQuoteTerms) => ({ principal: creditCommit(t.principal, t.salts.principal),
  installments: t.schedule.installments.map((a, k) => creditCommit({ amount: a, currency: t.principal.currency }, t.salts.installments[k]!)) });
/** Equal installments: the loan amount with interest, the remainder of minor units goes into the last one. */
export function installmentsOf(principal: number, rate_bp: number, n: number): number[] {
  const total = principal + Math.ceil(principal * rate_bp / 10_000), each = Math.floor(total / n);
  return Array.from({ length: n }, (_, k) => k === n - 1 ? total - each * (n - 1) : each);
}
