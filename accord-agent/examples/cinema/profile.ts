// Profile tickets/v0 (accord-protocol/spec/domains/tickets): tickets for screenings and events. Payment plan and organizer
// rules. The same for both sides: copies in accord-node/examples/cinema and accord-agent/examples/cinema. ADR 0016
import { canonicalBytes, toB64u, type Did, type Json, type Cond } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'tickets/v0';
export const TICKET_TYPE = 'event.ticket';
export interface Money { amount: number; currency: string }

/**
 * The organizer's rules for a screening — in the quote:
 * - transfers: how many times a ticket may be transferred (0 — bound to a person);
 * - per_person: how many tickets per person per screening (by the passport anchor), against scalping;
 * - settle: when the money goes to the organizer — on_issue (when the tickets are issued) or after_start (when the screening
 *   starts; until then cancelling the screening or returning tickets to the box office gives the money back);
 * - return_until_ms, return_fee_pct: tickets can be returned up to this many ms before the start, fee kept (after_start only).
 */
export interface TicketRules { transfers: number; per_person: number; settle: 'on_issue' | 'after_start'; return_before_ms: number; return_fee_pct: number }

/** Plan terms from the moment of the quote: issue the tickets, screening start. */
export interface PlanParams { issue_ms: number; start_ms: number; settle: TicketRules['settle'] }

/**
 * One payout to the organizer from the buyer's locked money. on_issue — on the fact "issued". after_start — at the start of the
 * screening, if issued, not cancelled and not returned; on a return (confirmed by the organizer) — only the fee (a hidden amount in
 * the fact), the rest to the buyer; screening cancelled — everything to the buyer. Tickets not issued in time — everything back.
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

/** The price — sealed for the buyer and the organizer. */
export interface PricePart { per_seat: Money; total: Money }
export interface TicketsQuoteTerms {
  session: { id: string; title: string; venue: string; hall: string; starts_at: string; duration_min: number };
  seats: string[]; holders: Did[]; price: Json; rules: TicketRules; plan: Omit<PlanParams, 'settle'>;
  hold: string; deal_key: Did; pay_to: ShieldedAddress;
  /** Until when the payment must be in the network: later the reserve is given up. */
  pay_by?: string;
}
export interface TicketsPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
