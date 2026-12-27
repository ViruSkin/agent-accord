// Профиль tickets/v0 (accord-protocol/spec/domains/tickets): билеты на сеансы и мероприятия. План оплаты и правила
// организатора. Одинаков у сторон: копии в accord-node/examples/cinema и accord-agent/examples/cinema. ADR 0016
import { canonicalBytes, toB64u, type Did, type Json, type Cond } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'tickets/v0';
export const TICKET_TYPE = 'event.ticket';
export interface Money { amount: number; currency: string }

/**
 * Правила организатора на сеанс — в котировке:
 * - transfers: сколько раз билет можно передать (0 — именной);
 * - per_person: сколько билетов на одного человека на сеанс (по якорю паспорта), против скупки;
 * - settle: когда деньги уходят организатору — on_issue (при выдаче билетов) или after_start (в начале сеанса;
 *   до этого отмена сеанса и возврат в кассу возвращают деньги);
 * - return_until_ms, return_fee_pct: сдать в кассу можно до стольких-то мс до начала, удержание (только after_start).
 */
export interface TicketRules { transfers: number; per_person: number; settle: 'on_issue' | 'after_start'; return_before_ms: number; return_fee_pct: number }

/** Сроки плана от момента котировки: выдать билеты, начало сеанса. */
export interface PlanParams { issue_ms: number; start_ms: number; settle: TicketRules['settle'] }

/**
 * Одна выплата организатору из блокировки покупателя. on_issue — по факту «выдано». after_start — в начале сеанса, если
 * выдано, не отменено и не сдано; при сдаче (организатор подтвердил возврат) — только удержание (скрытая сумма в факте),
 * остальное покупателю; отмена сеанса — всё покупателю. Не выдали билеты к сроку — всё назад.
 */
export function ticketsPlan(p: PlanParams): PlanPublic {
  const issued: Cond = { fact: 'issued', by: 'organizer' };
  const cancelled: Cond = { fact: 'cancelled', by: 'organizer' };
  const returned: Cond = { fact: 'return_accepted', by: 'organizer' };
  const payout = p.settle === 'on_issue'
    ? { to: 'organizer', release: issued }
    : { to: 'organizer', amount_from: { fact: 'return_accepted', by: 'organizer', field: 'fee' },
        release: { any: [{ all: [issued, { deadline: { ms: p.start_ms } }, { not: cancelled }, { not: returned }] }, { all: [returned, { not: cancelled }] }] }, cancel: cancelled };
  return { payer: 'buyer', payouts: [payout as PlanPublic['payouts'][number]], refund_all: { all: [{ deadline: { ms: p.issue_ms } }, { not: issued }] } };
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Цена — запечатана для покупателя и организатора. */
export interface PricePart { per_seat: Money; total: Money }
export interface TicketsQuoteTerms {
  session: { id: string; title: string; venue: string; hall: string; starts_at: string; duration_min: number };
  seats: string[]; holders: Did[]; price: Json; rules: TicketRules; plan: Omit<PlanParams, 'settle'>;
  hold: string; deal_key: Did; pay_to: ShieldedAddress;
}
export interface TicketsPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
