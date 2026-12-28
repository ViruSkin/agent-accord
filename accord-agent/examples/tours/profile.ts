// Profile tours/v0 (accord-protocol/spec/domains/tours): group excursions and trips with a participant threshold. Each
// tourist has a separate deal with the guide; all deals refer to a network group: at the moment of decision the network counts the payments
// admitted by the guide — at least min reached, and the money goes to the guide on check-in by meeting; not reached — everything goes back to everyone by itself. ADR 0088
// The same for both sides: copies in accord-node/examples/tours and accord-agent/examples/tours.
import { canonicalBytes, toB64u, type Did, type Json, type Cond } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'tours/v0';
export interface Money { amount: number; currency: string }

/** Trip: times by network time (ms since the epoch). decide_at — the moment of deciding whether the group is complete, before the start. */
export interface Trip { code: string; title: string; place: string; starts_at: number; ends_at: number; decide_at: number; price: Money; min: number; max: number }

/**
 * Tourist's plan: payment to the guide — when the group is complete and the tourist came (meeting over the near channel). Everything back —
 * the group is not complete (or the deal was not admitted), the guide cancelled before the meeting, the tourist withdrew before the decision, there was
 * no meeting by the end of the trip.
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

/** The guide's quote for one seat: trip, price, network group, deal key and address. */
export interface TourQuoteTerms { trip: Trip; group: string; hold: string; deal_key: Did; pay_to: ShieldedAddress }
export interface TourPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
