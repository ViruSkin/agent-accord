// Профиль fund/v0 (aox-protocol/spec/domains/fund): сбор средств «всё или ничего». Каждый взнос — своя сделка
// участника с организатором; все ссылаются на группу сети по сумме: в момент решения сеть складывает допущенные
// взносы — набралось не меньше цели, и деньги организатору; нет — всем назад само. ADR 0089
// Одинаков у обеих сторон: копии в aox-node/examples/fund и aox-agent/examples/fund.
import { canonicalBytes, toB64u, type Did, type Json, type Cond } from 'aox-core';
import type { PlanPublic, ShieldedAddress } from '../../../aox-chain/src/index.ts';

export const PROFILE = 'fund/v0';
export interface Money { amount: number; currency: string }

/**
 * Сбор: цель (сумма и валюта), наименьший взнос, момент решения по часам сети (мс от эпохи). withdraw_until — до
 * какого момента отказ возвращает взнос: позже — нет, чтобы организатор успел доказать цель заново до решения.
 */
export interface Campaign { code: string; title: string; target: Money; min_pledge: number; withdraw_until: number; decide_at: number }

/** План взноса: набралось — организатору; не набралось (или взнос не допущен) — назад; отказ до withdraw_until — назад. */
export function pledgePlan(group: string, withdraw_until: number): PlanPublic {
  const reached: Cond = { group: { id: group, outcome: 'reached' } }, failed: Cond = { group: { id: group, outcome: 'failed' } };
  return { payer: 'backer', payouts: [{ to: 'organizer', release: reached }],
    refund_all: { any: [failed, { all: [{ fact: 'cancel', by: 'backer' }, { not: { time: { at: withdraw_until } } }, { not: reached }, { not: failed }] }] } };
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Котировка организатора: сбор, группа сети, ключ сделки и адрес. */
export interface FundQuoteTerms { campaign: Campaign; group: string; deal_key: Did; pay_to: ShieldedAddress }
/**
 * Взнос в условиях сделки: сумма и соль скрытого условия блокировки. Их знает только организатор: из них он строит
 * доказательство суммы группы (spec 12 §Группы) — сеть сумм не видит.
 */
export interface Pledge { amount: number; salt: string }
export interface FundPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
