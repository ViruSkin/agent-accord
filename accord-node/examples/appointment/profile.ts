// Profile appointment/v0 (accord-protocol/spec/domains/appointment, ADR 0125): booking a master — a haircut, nails, a massage. Several services
// in one visit, a named master, a no-show fee, a penalty when the salon fails, a move to another time without losing money.
// The same for both sides: copies in accord-node/examples/appointment and accord-agent/examples/appointment.
import { canonicalString, type ArbiterFeeCap, type Cond, type Did, type Json } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'appointment/v0';
export const MT_SLOTS = 'appointment.slots';
export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
export interface Money { amount: number; currency: string }
/** price — the most the visit may cost; the salon states the final price at the end, it can only be lower. */
export interface PricePart { price: Money; no_show_fee: Money; penalty: Money }
/** Terms from the payment lock: free cancellation until, arrive by, serve by; confirm_ms — silence after the visit means consent. */
export interface PlanParams { cancel_free_ms: number; arrive_ms: number; serve_ms: number; confirm_ms: number }
export const PAYOUT = { price: 0, no_show: 1, penalty: 2, arbiter: 3 } as const;

/**
 * Everything goes back to both sides: the client cancelled in time; the salon replaced the master and the client does not want another one;
 * both released the booking (it was moved to another time).
 */
export function visitPlan(p: PlanParams): PlanPublic {
  const arrived: Cond = { cosigned: { fact: 'arrived', by: 'salon', with: 'client', near: true } }, served: Cond = { fact: 'served', by: 'salon' };
  const disputed: Cond = { fact: 'disputed', by: 'client' }, ruling: Cond = { fact: 'ruling', by: 'arbiter' }, cancel: Cond = { fact: 'cancel', by: 'client' };
  const salonCancel: Cond = { all: [{ fact: 'cancelled', by: 'salon' }, { not: arrived }] };
  const done: Cond = { all: [arrived, served, { any: [{ fact: 'received', by: 'client' }, { all: [{ after: { fact: 'served', by: 'salon', ms: p.confirm_ms } }, { not: disputed }] }] }] };
  const noShow: Cond = { all: [{ deadline: { ms: p.arrive_ms } }, { not: arrived }, { not: { fact: 'cancelled', by: 'salon' } }] };
  const fault: Cond = { any: [salonCancel, { all: [{ deadline: { ms: p.serve_ms } }, arrived, { not: served }, { not: disputed }] }] };
  const ruled = (field: string) => ({ fact: 'ruling', by: 'arbiter', field });
  return {
    payer: 'client',
    payouts: [
      { to: 'salon', amount_from: [ruled('price'), { fact: 'served', by: 'salon', field: 'price' }], release: { any: [done, ruling] }, cancel: { any: [noShow, fault] } },
      { to: 'salon', amount_from: [ruled('no_show')], release: { any: [noShow, ruling] }, cancel: { any: [arrived, salonCancel] } },
      { to: 'client', from_deposit: 'salon', amount_from: [ruled('penalty')], release: { any: [fault, ruling] }, cancel: { any: [done, noShow] } },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { any: [done, noShow, fault] } },
    ],
    refund_all: { any: [
      { all: [cancel, { not: { deadline: { ms: p.cancel_free_ms } } }, { not: arrived }] },
      { all: [cancel, { fact: 'replaced', by: 'salon' }, { not: arrived }] },
      { all: [{ agree: { fact: 'release', by: ['client', 'salon'] } }, { not: arrived }] },
    ] },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as unknown as PlanPublic;
}
export const sameJson = (a: unknown, b: unknown) => canonicalString(a as Json) === canonicalString(b as Json);

/** The salon's quote. instead_of — our booking this one replaces: it is released by both once this one is paid. */
export interface VisitTerms {
  services: string[]; master: string; at: string; duration_ms: number; price: Json; plan: PlanParams; instead_of?: string;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true; deal_key: Did; pay_to: ShieldedAddress; pay_by: string;
}
export interface VisitPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
/** A free time: when and with whom. */
export interface Slot { at: string; master: string }
