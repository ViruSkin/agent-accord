// Профиль credit/v0 (accord-protocol/spec/domains/credit): кредит под залог с погашением по графику (ADR 0101). Одна
// сделка сети: заёмщик блокирует залог строкой кредитору; кредитор вносит залогом сумму кредита строкой заёмщику —
// со скрытым условием; каждый взнос заёмщик вносит залогом в ту же сделку — тоже со скрытым условием своего номера.
// Всё решает сеть по плану: сумма кредита — заёмщику, как только внесена; взнос — кредитору, как только внесён; все
// взносы внесены — залог назад заёмщику; взнос не внесён к своему сроку с отсрочкой — залог кредитору. Ни сумм, ни
// валют в плане нет.
// Одинаков у обеих сторон: копии в accord-node/examples/lender и accord-agent/examples/credit.
import { canonicalBytes, toB64u, type Did, type Json, type Cond } from 'accord-core';
import { condCommitment, assetField, hex, unhex, type PlanPublic, type ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'credit/v0';
/** Утверждение реестра в паспорте кредитора: лицензия на выдачу кредитов. */
export const LENDER_CLAIM = 'lender_license';
export interface Money { amount: number; currency: string }

/** Номера выплат: 0 — залог (кредитору при просрочке), 1 — сумма кредита заёмщику, 2 + k — взнос k кредитору. */
export const PAYOUT = { collateral: 0, principal: 1, installment: (k: number) => 2 + k } as const;
/** Больше взносов в одном кредите не бывает. */
export const MAX_INSTALLMENTS = 36;

/** Скрытое условие залога: не меньше amount в валюте currency; соль — из котировки. */
export const creditCommit = (m: Money, salt: string): string => hex(condCommitment(BigInt(m.amount), assetField(m.currency), unhex(salt)));

/** График: взносы по порядку, период между сроками, отсрочка после срока, срок внесения суммы кредита. */
export interface Schedule { installments: number[]; period_ms: number; grace_ms: number; fund_ms: number }

/** План кредита: условия — только по скрытым условиям залогов и срокам от блокировки залога. */
export function creditPlan(s: Schedule, commits: { principal: string; installments: string[] }): PlanPublic {
  const funded: Cond = { deposited: { by: 'lender', min: 1, commit: commits.principal } };
  const paid = (k: number): Cond => ({ deposited: { by: 'borrower', min: 1, commit: commits.installments[k]! } });
  const missed: Cond[] = commits.installments.map((_, k) => ({ all: [{ deadline: { ms: (k + 1) * s.period_ms + s.grace_ms } }, { not: paid(k) }] }));
  return { payer: 'borrower',
    payouts: [
      { to: 'lender', release: { all: [funded, { any: missed }] }, cancel: { all: commits.installments.map((_, k) => paid(k)) } },
      { to: 'borrower', from_deposit: 'lender', release: funded },
      // залог взыскан — невнесённые взносы больше не нужны: выплаты отменяются, сделка закрывается
      ...commits.installments.map((_, k) => ({ to: 'lender', from_deposit: 'borrower', release: paid(k), cancel: { all: [{ any: missed }, { not: paid(k) }] } })),
    ],
    refund_all: { all: [{ deadline: { ms: s.fund_ms } }, { not: funded }] } };
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Котировка кредитора: сумма, залог, график, соли условий, паспорт с лицензией, ключ сделки и адрес. */
export interface CreditQuoteTerms {
  principal: Money; collateral: Money; schedule: Schedule;
  /** Ставка за весь срок в базисных пунктах: сумма взносов = сумма кредита × (1 + rate_bp / 10⁴). */
  rate_bp: number;
  salts: { principal: string; installments: string[] };
  credential: Json;
  deal_key: Did; pay_to: ShieldedAddress;
}
export interface CreditPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
/** Скрытые условия котировки — по её солям. */
export const commitsOf = (t: CreditQuoteTerms) => ({ principal: creditCommit(t.principal, t.salts.principal),
  installments: t.schedule.installments.map((a, k) => creditCommit({ amount: a, currency: t.principal.currency }, t.salts.installments[k]!)) });
/** Взносы поровну: сумма кредита с процентами, остаток копеек — в последний. */
export function installmentsOf(principal: number, rate_bp: number, n: number): number[] {
  const total = principal + Math.ceil(principal * rate_bp / 10_000), each = Math.floor(total / n);
  return Array.from({ length: n }, (_, k) => k === n - 1 ? total - each * (n - 1) : each);
}
