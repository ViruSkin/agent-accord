// Профиль fund/v0 (aox-protocol/spec/domains/fund): сбор средств «всё или ничего». Каждый взнос — своя сделка
// участника с организатором; все ссылаются на группу сети по сумме: в момент решения сеть складывает допущенные
// взносы — набралось не меньше цели, и деньги организатору; нет — всем назад само. ADR 0089
// Подряд после сбора (award): исполнителя организатор выбирает, когда набралось, — взносы переносятся прямо в договор
// с исполнителем (ADR 0094), минуя кошелёк организатора; не выбрал к сроку — всем назад.
// Одинаков у обеих сторон: копии в aox-node/examples/fund и aox-agent/examples/fund.
import { canonicalBytes, toB64u, hashId, type Did, type Json, type Cond, type HashId } from 'aox-core';
import type { PlanPublic, ShieldedAddress } from '../../../aox-chain/src/index.ts';

export const PROFILE = 'fund/v0';
export interface Money { amount: number; currency: string }

/**
 * Сбор: цель (сумма и валюта), наименьший взнос, момент решения по часам сети (мс от эпохи). withdraw_until — до
 * какого момента отказ возвращает взнос: позже — нет, чтобы организатор успел доказать цель заново до решения.
 */
export interface Campaign { code: string; title: string; target: Money; min_pledge: number; withdraw_until: number; decide_at: number; award?: Award }
/**
 * Подряд после сбора: до until организатор называет исполнителя, взносы переносятся в договоры с ним; работа — к
 * finish_by. Деньги организатору не приходят.
 */
export interface Award { until: number; finish_by: number }

/**
 * План взноса: набралось — организатору; не набралось (или взнос не допущен) — назад; отказ до withdraw_until — назад.
 * С подрядом (award): организатору — только если участник сам отдал (`release`); после `award` организатора — перенос
 * в договор с исполнителем; набралось, а к award.until не перенесён — назад.
 */
export function pledgePlan(group: string, withdraw_until: number, award?: Award): PlanPublic {
  const reached: Cond = { group: { id: group, outcome: 'reached' } }, failed: Cond = { group: { id: group, outcome: 'failed' } };
  const payout = award
    ? { to: 'organizer', release: { all: [reached, { fact: 'release', by: 'backer' }] } as Cond, cancel: { all: [reached, { time: { at: award.until } }] } as Cond, move: { fact: 'award', by: 'organizer' } }
    : { to: 'organizer', release: reached };
  return { payer: 'backer', payouts: [payout],
    refund_all: { any: [failed, { all: [{ fact: 'cancel', by: 'backer' }, { not: { time: { at: withdraw_until } } }, { not: reached }, { not: failed }] }] } };
}
/**
 * Договор с исполнителем (сделка назначения переноса): участник — плательщик своей доли; исполнителю — когда организатор
 * принял работу (`accepted`); не принял к finish_by или отметил `failed` — назад участнику.
 */
export function contractPlan(finish_by: number): PlanPublic {
  const accepted: Cond = { fact: 'accepted', by: 'organizer' };
  return { payer: 'backer', payouts: [{ to: 'executor', release: accepted }],
    refund_all: { any: [{ fact: 'failed', by: 'organizer' }, { all: [{ time: { at: finish_by } }, { not: accepted }] }] } };
}
/** Договор взноса: его id и ключи (участник и организатор — как во взносе, исполнитель — из award). */
export const contractId = (pledge: HashId | string) => hashId({ award: pledge } as unknown as Json);
export const contractKeys = (pledgeKeys: Record<string, Did>, executor: Did) => ({ backer: pledgeKeys.backer!, executor, organizer: pledgeKeys.organizer! });
export const contractTerms = (finish_by: number, keys: Record<string, Did>) => hashId({ plan: contractPlan(finish_by), keys } as unknown as Json);
/** Факт award: исполнитель (паспорт организации, ключ договора, адрес) и куда переносить. */
export interface AwardData { executor: { did: Did; key: Did; pay_to: ShieldedAddress; credential: Json }; moves: { escrow: string; terms: string }[] }
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Котировка организатора: сбор, группа сети, ключ сделки и адрес. */
export interface FundQuoteTerms { campaign: Campaign; group: string; deal_key: Did; pay_to: ShieldedAddress }
/**
 * Взнос в условиях сделки: сумма и соль скрытого условия блокировки. Их знает только организатор: из них он строит
 * доказательство суммы группы (spec 12 §Группы) — сеть сумм не видит.
 */
export interface Pledge { amount: number; salt: string }
export interface FundPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
