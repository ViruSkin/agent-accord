import type { Did, Cond, AmountSource } from 'accord-core';
import type { PlanPublic } from '../../../accord-chain/src/index.ts';
// Payment plan of the commerce/v1 profile, without amounts. The same for the buyer, the shop, the carrier and the arbiter:
// each party builds it itself and compares. A copy of the function from accord-node/examples/commerce.ts:
// the parties are independent implementations of one profile.
export interface PlanPolicy {
  /** How long to wait for the buyer's confirmation after "delivered" before paying out automatically. */
  confirm_ms: number;
  /** How soon the shop must hand the order over to the carrier (for pickup, have it ready for collection); otherwise a full refund. */
  handover_ms: number;
  /** Pickup: how long the order waits for the buyer from the moment of payment; not collected — a full refund. 5 days by default. */
  pickup_ms?: number;
}
export const DEFAULT_POLICY: PlanPolicy = { confirm_ms: 3 * 86_400_000, handover_ms: 2 * 86_400_000 };
export const DEFAULT_PICKUP_MS = 5 * 86_400_000;
export type Fulfillment = 'delivery' | 'pickup';

/** Payout numbers of the plan. */
export const PAYOUT = { seller: 0, carrier: 1, arbiter: 2, premium: 3, indemnity: 4 } as const;
/** Payout numbers of the pickup plan: there is no carrier and no cargo insurance. */
export const PAYOUT_PICKUP = { seller: 0, arbiter: 1 } as const;
export const arbiterPayout = (f: Fulfillment) => f === 'pickup' ? PAYOUT_PICKUP.arbiter : PAYOUT.arbiter;

export function commercePlan(p: { arbiter: boolean; insurance: boolean; policy?: PlanPolicy; pickup?: boolean; /** the hash of the terms of tax from the shop's quote (ADR 0135) */ tax?: string }): PlanPublic {
  const pol = p.policy ?? DEFAULT_POLICY;
  if (p.pickup) return pickupPlan(p.arbiter, pol, p.tax);
  const settled: Cond = { agree: { fact: 'settlement', by: ['buyer', 'seller', 'carrier'] } };
  // payout by deadline only if "delivered" has a meeting proof: the buyer's signature received in person (ADR 0012);
  // without it the courier gets nothing until the buyer confirms or the arbiter rules
  const quietly: Cond = { all: [{ cosigned: { fact: 'delivered', by: 'carrier', with: 'buyer', near: true } }, { after: { fact: 'delivered', by: 'carrier', ms: pol.confirm_ms } }, { not: { fact: 'disputed', by: 'buyer' } }] };
  const ruling: Cond = { fact: 'ruling', by: 'arbiter' };
  const release: Cond = { any: [{ fact: 'received', by: 'buyer' }, quietly, settled, ...(p.arbiter ? [ruling] : [])] };
  const noDispute: Cond = { any: [{ fact: 'received', by: 'buyer' }, quietly, settled] };
  const from = (field: string, base: AmountSource[] = []): AmountSource[] => [
    ...(p.arbiter ? [{ fact: 'ruling', by: 'arbiter', field }] : []),
    { fact: 'settlement', by: 'buyer', field },
    ...base,
  ];
  const payouts: PlanPublic['payouts'] = [
    { to: 'seller', ...(p.tax ? { tax: p.tax } : {}), amount_from: from('seller', [{ fact: 'picked', by: 'seller', field: 'amount' }]), release },
    { to: 'carrier', amount_from: from('carrier'), release },
  ];
  if (p.arbiter) payouts.push({ to: 'arbiter', release: ruling, cancel: noDispute, from_deposits: true });
  if (p.arbiter && p.insurance) {
    payouts.push({ to: 'insurer', release, from_deposit: 'seller' });
    payouts.push({ to: 'seller', amount_from: { fact: 'ruling', by: 'arbiter', field: 'indemnity' }, release: ruling, cancel: noDispute, from_deposit: 'insurer' });
  }
  return {
    payer: 'buyer', payouts, dispute_event: 'disputed', settlement_event: 'settlement',
    // full refund: the shop did not hand the order over in time, or the buyer cancelled the order before the handover (whichever is first in the network)
    refund_all: { any: [
      { all: [{ deadline: { ms: pol.handover_ms } }, { not: { fact: 'handed_over', by: 'seller' } }] },
      { all: [{ fact: 'cancel', by: 'buyer' }, { not: { fact: 'handed_over', by: 'seller' } }] },
    ] },
    ...(p.arbiter ? { forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' } } : {}),
  };
}

/**
 * Pickup plan: 0 — to the shop, with an arbiter 1 — the arbiter fee (from the parties' deposits).
 * Collection at the counter is the shop's `collected` fact with a meeting proof (near channel, ADR 0012, 0026);
 * the payout by deadline without a dispute happens only with it. A full refund if the shop did not have the order ready (`ready`)
 * in time or the buyer did not collect it by the pickup deadline. "Collected" without the buyer's code does not prevent the refund.
 */
function pickupPlan(arbiter: boolean, pol: PlanPolicy, tax?: string): PlanPublic {
  const handed: Cond = { cosigned: { fact: 'collected', by: 'seller', with: 'buyer', near: true } };
  const settled: Cond = { agree: { fact: 'settlement', by: ['buyer', 'seller'] } };
  const quietly: Cond = { all: [handed, { after: { fact: 'collected', by: 'seller', ms: pol.confirm_ms } }, { not: { fact: 'disputed', by: 'buyer' } }] };
  const ruling: Cond = { fact: 'ruling', by: 'arbiter' };
  const received: Cond = { fact: 'received', by: 'buyer' };
  const release: Cond = { any: [received, quietly, settled, ...(arbiter ? [ruling] : [])] };
  const noDispute: Cond = { any: [received, quietly, settled] };
  const payouts: PlanPublic['payouts'] = [{ to: 'seller', ...(tax ? { tax } : {}), amount_from: [...(arbiter ? [{ fact: 'ruling', by: 'arbiter', field: 'seller' }] : []), { fact: 'settlement', by: 'buyer', field: 'seller' }, { fact: 'picked', by: 'seller', field: 'amount' }], release }];
  if (arbiter) payouts.push({ to: 'arbiter', release: ruling, cancel: noDispute, from_deposits: true });
  const notTaken: Cond[] = [{ not: handed }, { not: received }];
  return {
    payer: 'buyer', payouts, dispute_event: 'disputed', settlement_event: 'settlement',
    refund_all: { any: [
      { all: [{ deadline: { ms: pol.handover_ms } }, { not: { fact: 'ready', by: 'seller' } }, ...notTaken] },
      { all: [{ deadline: { ms: pol.pickup_ms ?? DEFAULT_PICKUP_MS } }, ...notTaken] },
      // the buyer cancelled the order before it was given out
      { all: [{ fact: 'cancel', by: 'buyer' }, ...notTaken] },
    ] },
    ...(arbiter ? { forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' } } : {}),
  };
}
export type { Did };

// ---------- purchase return (commerce/return/v1) ----------
export const RETURN_PROFILE = 'commerce/return/v1';
/** The shop's return rules are open in its quote and therefore in the purchase agreement: how many days after the deal
 * closes a return is possible and how long to wait for the buyer to bring the goods. Goods sold by weight cannot be returned. */
export interface ReturnPolicy { days: number; bring_ms: number; /** a return by courier (ADR 0159); absent — only at the counter */ courier?: CourierReturnRules; /** an exchange: how long the shop may take to give the other goods; absent — no exchanges */ exchange_ms?: number }
/** Number of the payout refunding the buyer. */
export const PAYOUT_RETURN = { buyer: 0 } as const;
/**
 * Return plan: the shop pays. The money goes to the buyer once they have handed the goods back at the counter: the buyer's `handed_back`
 * fact with the shop's meeting proof (the terminal signed the acceptance over the near channel). The shop's signature stays
 * with the buyer, so the shop cannot take the goods and keep the money. Not brought in time — the money goes back to the shop.
 */
export function returnPlan(bring_ms: number): PlanPublic {
  const back: Cond = { cosigned: { fact: 'handed_back', by: 'buyer', with: 'seller', near: true } };
  return { payer: 'seller', payouts: [{ to: 'buyer', release: back }], refund_all: { all: [{ deadline: { ms: bring_ms } }, { not: back }] } } as PlanPublic;
}

// ---------- return by courier (commerce/return-courier/v1) and exchange (commerce/exchange/v1), ADR 0159 ----------
export const RETURN_COURIER_PROFILE = 'commerce/return-courier/v1';
export const EXCHANGE_PROFILE = 'commerce/exchange/v1';
/** What the shop says about a return by courier: the most it pays for the carriage, when the courier must have come, how long it may carry, how long the shop inspects. */
export interface CourierReturnRules { max: number; pickup_ms: number; carry_ms: number; inspect_ms: number }
/**
 * The shop pays: 0 — the refund, 1 — the carriage, 2 — the arbiter (from deposits). The buyer hands the goods to the courier by a meeting (`handed_back`), the courier hands them to the
 * shop by a meeting (`delivered`). Then the money goes when the shop has accepted them or has not disputed them within the inspection time; not carried
 * in time — the refund goes to the buyer all the same: they no longer have the goods. The courier did not come — everything goes back to the shop.
 */
export function courierReturnPlan(t: CourierReturnRules): PlanPublic {
  const back: Cond = { cosigned: { fact: 'handed_back', by: 'buyer', with: 'carrier', near: true } }, there: Cond = { cosigned: { fact: 'delivered', by: 'carrier', with: 'seller', near: true } };
  const ruling: Cond = { fact: 'ruling', by: 'arbiter' }, calm = (by: string): Cond => ({ not: { fact: 'disputed', by } });
  const took: Cond = { all: [there, { any: [{ fact: 'accepted', by: 'seller' }, { all: [{ after: { fact: 'delivered', by: 'carrier', ms: t.inspect_ms } }, calm('seller')] }] }] };
  const late: Cond = { all: [back, { after: { fact: 'handed_back', by: 'buyer', ms: t.carry_ms } }, { not: there }] };
  const refund: Cond = { any: [took, { all: [late, calm('seller')] }] }, lost: Cond = { all: [late, calm('carrier')] };
  const field = (f: string) => [{ fact: 'ruling', by: 'arbiter', field: f }];
  return { payer: 'seller', payouts: [
    { to: 'buyer', amount_from: field('buyer'), release: { any: [refund, ruling] } },
    { to: 'carrier', amount_from: field('carrier'), release: { any: [took, ruling] }, cancel: lost },
    { to: 'arbiter', from_deposits: true, release: ruling, cancel: { all: [refund, { any: [took, lost] }] } },
  ], refund_all: { all: [{ deadline: { ms: t.pickup_ms } }, { not: back }] }, dispute_event: 'disputed', forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' } } as PlanPublic;
}
/**
 * Exchange for the same price (another size or colour): the shop locks the price of the goods. The buyer hands them back at the counter (`handed_back`) and gets the other
 * ones (`exchanged`), each by a meeting: then the money stays with the shop. Taken back but nothing given within give_ms — the money goes to the buyer.
 */
export function exchangePlan(t: { bring_ms: number; give_ms: number }): PlanPublic {
  const back: Cond = { cosigned: { fact: 'handed_back', by: 'buyer', with: 'seller', near: true } }, given: Cond = { cosigned: { fact: 'exchanged', by: 'seller', with: 'buyer', near: true } };
  return { payer: 'seller', payouts: [{ to: 'buyer', release: { all: [back, { after: { fact: 'handed_back', by: 'buyer', ms: t.give_ms } }, { not: given }] }, cancel: { all: [back, given] } }],
    refund_all: { all: [{ deadline: { ms: t.bring_ms } }, { not: back }] } } as PlanPublic;
}
