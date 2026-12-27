// Профиль tours/v0 (accord-protocol/spec/domains/tours): групповые экскурсии и туры с порогом участников. Каждый
// турист — своя сделка с гидом; все сделки ссылаются на группу сети: в момент решения сеть считает допущенные гидом
// оплаты — набралось не меньше min, и деньги гиду по явке встречей; не набралось — всем всё назад само. ADR 0088
// Одинаков у обеих сторон: копии в accord-node/examples/tours и accord-agent/examples/tours.
import { canonicalBytes, toB64u, type Did, type Json, type Cond } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'tours/v0';
export interface Money { amount: number; currency: string }

/** Тур: время по часам сети (мс от эпохи). decide_at — момент решения «набралась ли группа», до начала. */
export interface Trip { code: string; title: string; place: string; starts_at: number; ends_at: number; decide_at: number; price: Money; min: number; max: number }

/**
 * План туриста: оплата гиду — когда группа набралась и турист пришёл (встреча по ближнему каналу). Всё назад —
 * группа не набралась (или сделку не допустили), гид отменил до встречи, турист отказался до решения, к концу тура
 * встречи не было.
 */
export function tourPlan(p: { group: string; end_at: number }): PlanPublic {
  const reached: Cond = { group: { id: p.group, outcome: 'reached' } }, failed: Cond = { group: { id: p.group, outcome: 'failed' } };
  const met: Cond = { cosigned: { fact: 'checked_in', by: 'guide', with: 'tourist', near: true } };
  return { payer: 'tourist',
    payouts: [{ to: 'guide', release: { all: [reached, met] } }],
    refund_all: { any: [failed,
      { all: [{ fact: 'cancelled', by: 'guide' }, { not: met }] },
      { all: [{ fact: 'cancel', by: 'tourist' }, { not: reached }, { not: failed }] },
      { all: [{ time: { at: p.end_at } }, { not: met }] }] } };
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Котировка гида на одно место: тур, цена, группа сети, ключ сделки и адрес. */
export interface TourQuoteTerms { trip: Trip; group: string; hold: string; deal_key: Did; pay_to: ShieldedAddress }
export interface TourPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
