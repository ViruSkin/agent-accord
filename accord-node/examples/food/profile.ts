// Profile food/v0 (accord-protocol/spec/domains/food): restaurant food with delivery. A composite order — several kitchens
// and a courier in one agreement; atomicity comes from confirmation (spec 04 §Composite order): until ALL parties confirm
// the order with the fact accepted, nobody starts, and if it is not confirmed in time — all the money goes back. After confirmation each
// part lives on its own: a kitchen did not hand over to the courier in time — its part goes back, the rest gets delivered. The same for all sides:
// copies in accord-node/examples/food and accord-agent/examples/food. ADR 0038
import { hashId, canonicalBytes, toB64u, type Did, type Json, type Credential, type Disclosure, type Cond } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'food/v0';
/** Kitchens per order: the payer locks the payouts in one operation — up to 4 lines, one of them for the courier. */
export const MAX_KITCHENS = 3;
export const CUISINES = ['thai', 'japanese', 'italian', 'indian', 'burgers', 'vegan', 'desserts', 'coffee'] as const;
export type Cuisine = typeof CUISINES[number];
/** The kitchen's food license — a claim in its passport. */
export const FOOD_LICENSE = 'food_license';
export interface Money { amount: number; currency: string }
export interface Geo { lat_e6: number; lon_e6: number }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/** Role of kitchen k (from zero): kitchen_1, kitchen_2… */
export const kitchenRole = (k: number) => `kitchen_${k + 1}`;
export const ev = (e: string, k: number) => `${e}_${k + 1}`;

/**
 * Terms from the payment lock: everyone confirms the order — accept_ms; hand over to the courier — ready_ms; deliver — deliver_ms.
 */
export interface FoodTiming { accept_ms: number; ready_ms: number; deliver_ms: number;
  /** Promised delivery time (ADR 0045): nothing handed over by then — the buyer gets a discount from the courier's deposit. */
  promise_ms?: number }

/** Everyone confirmed: each kitchen and the courier — the fact accepted. From this moment the order is on. */
export const committed = (kitchens: number): Cond => ({ all: [...Array.from({ length: kitchens }, (_, k) => ({ fact: 'accepted', by: kitchenRole(k) })), { fact: 'accepted', by: 'courier' }] });

/**
 * Plan: a payout to each kitchen and to the courier.
 * - to kitchen k — when the courier handed its bag to the buyer (delivered_k, a meeting with the buyer under the bag act) or when
 *   the courier picked up the bag (picked_k) and the delivery time has passed: from there on the bag is the courier's concern;
 * - the part of kitchen k is cancelled if the bag is not picked up by the ready time;
 * - to the courier — when at least one bag is handed over; cancelled if nothing is handed over by the delivery time;
 * - everything back — if not everyone confirmed by the confirmation time.
 */
export function foodPlan(kitchens: number, t: FoodTiming): PlanPublic {
  const delivered = (k: number): Cond => ({ cosigned: { fact: ev('delivered', k), by: 'courier', with: 'buyer', near: true } });
  const picked = (k: number): Cond => ({ fact: ev('picked', k), by: 'courier' });
  const ks = Array.from({ length: kitchens }, (_, k) => k);
  return {
    payer: 'buyer',
    payouts: [
      ...ks.map(k => ({ to: kitchenRole(k), release: { any: [delivered(k), { all: [picked(k), { deadline: { ms: t.deliver_ms } }] }] },
        cancel: { all: [{ deadline: { ms: t.ready_ms } }, { not: picked(k) }] } })),
      { to: 'courier', release: { any: ks.map(delivered) }, cancel: { all: [{ deadline: { ms: t.deliver_ms } }, ...ks.map(k => ({ not: delivered(k) }))] } },
      // late delivery discount: the courier picked something up but handed nothing over by the promised time — its deposit goes to the buyer
      ...(t.promise_ms ? [{ to: 'buyer', from_deposit: 'courier',
        release: { all: [{ deadline: { ms: t.promise_ms } }, { any: ks.map(picked) }, ...ks.map(k => ({ not: delivered(k) }))] },
        cancel: { any: [...ks.map(delivered), { all: [{ deadline: { ms: t.accept_ms } }, { not: committed(kitchens) }] }, { all: [{ deadline: { ms: t.ready_ms } }, ...ks.map(k => ({ not: picked(k) }))] }] } }] : []),
    ],
    refund_all: { all: [{ deadline: { ms: t.accept_ms } }, { not: committed(kitchens) }] },
  } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** A kitchen's bag: what is inside and the seal. The bag hash is in the facts "picked" and "delivered"; the buyer confirms the meeting under it. */
export interface Bag { part: number; kitchen: Did; items: { code: string; qty: number }[]; seal: string; at: string }
export const bagHash = (b: Bag): string => hashId(b as unknown as Json);

// ---------- quotes ----------

export interface Item { code: string; qty: number }
/** Kitchen: item prices and the total are sealed for the buyer and the kitchen; the food license is in the passport. */
export interface KitchenQuoteTerms { items: Item[]; price: Json; cook_ms: number; credential: BundleT; location: Geo; deal_key: Did; pay_to: ShieldedAddress }
export interface KitchenPrice { lines: { code: string; qty: number; each: Money }[]; total: Money }
/** Courier: the price is sealed for the buyer and the courier; the address — for the courier only. */
export interface CourierQuoteTerms { pickups: number; price: Json; deal_key: Did; pay_to: ShieldedAddress;
  /** Late delivery discount (sealed for the buyer and the courier, Money) and how long the courier needs from ready to handover. */
  late_fee?: Json; ride_ms?: number }
/** Index of the late delivery discount line: after the kitchens and the courier. */
export const latePayout = (kitchens: number) => kitchens + 1;
export interface FoodPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
/** This party's role in the offer (a kitchen may be kitchen_1 or kitchen_2). */
export const myRole = (roles: Record<string, Did>, me: Did) => Object.entries(roles).filter(([, d]) => d === me).map(([r]) => r);
export const kitchensIn = (roles: Record<string, Did>) => Object.keys(roles).filter(r => /^kitchen_\d+$/.test(r)).length;
