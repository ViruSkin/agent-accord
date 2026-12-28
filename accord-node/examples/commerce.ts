// Shared by the examples of the commerce sphere (profile commerce/v1). Not part of the framework.
// Each side sees only its own part (spec 04): contents and prices — the buyer and the shop, the delivery price —
// the buyer and the courier, the address — the courier. Payment is a shielded escrow of the Accord network (ADR 0009 item 21): the plan has no amounts,
// the amounts are in lines whose openings only their recipients get.
import { arbiterQuoteFee, AccordError, pickArbiter, commonArbiters, verifyQuote, withinCap, seal, unseal, isSealed, type TrustFeed, type Json, type Did, type Cond, type AmountSource, type Offer, type Quote, type ArbiterFeeCap, type KeyPair } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../accord-chain/src/index.ts';

export const PROFILE = 'commerce/v1';
export interface Money { amount: number; currency: string }
export const money = (amount: number, currency: string): Money => ({ amount, currency });
export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export type Body = Record<string, Json>;

export interface PlanPolicy {
  /** How long to wait for the buyer's confirmation after "delivered" before paying out automatically. */
  confirm_ms: number;
  /** Within what time the shop must hand the order over for delivery (for pickup — prepare it), otherwise a full refund. */
  handover_ms: number;
  /** Pickup: how long the order waits for the buyer from the moment of payment; not collected — a full refund. By default — 5 days. */
  pickup_ms?: number;
}
export const DEFAULT_POLICY: PlanPolicy = { confirm_ms: 3 * 86_400_000, handover_ms: 2 * 86_400_000 };
export const DEFAULT_PICKUP_MS = 5 * 86_400_000;

/** How the buyer gets the order: delivery (with a carrier) or pickup from a shop location. */
export type Fulfillment = 'delivery' | 'pickup';
export const fulfillmentOf = (offer: Offer): Fulfillment => (offer.terms as Body).fulfillment === 'pickup' ? 'pickup' : 'delivery';

/** Plan payout numbers — the same for all sides. */
export const PAYOUT = { seller: 0, carrier: 1, arbiter: 2, premium: 3, indemnity: 4 } as const;
/** Payout numbers of the pickup plan: no carrier and no cargo insurance. */
export const PAYOUT_PICKUP = { seller: 0, arbiter: 1 } as const;
export const arbiterPayout = (f: Fulfillment) => f === 'pickup' ? PAYOUT_PICKUP.arbiter : PAYOUT.arbiter;

/**
 * Payment plan commerce/v1 — without amounts: each side builds it itself and compares it as a whole.
 * Payouts: 0 — to the shop (from the buyer's lock), 1 — to the delivery (from the same lock); with an arbiter 2 — the arbiter's
 * fee (from the parties' deposits, the loser pays); with insurance 3 — the premium to the insurer (the shop's deposit),
 * 4 — indemnity to the shop (the insurer's deposit, only by the arbiter's ruling).
 * The deposits are not part of the plan's conditions: they are checked by those who need them (the shop does not hand over goods without cover).
 */
export function commercePlan(p: { arbiter: boolean; insurance: boolean; policy?: PlanPolicy; pickup?: boolean }): PlanPublic {
  const pol = p.policy ?? DEFAULT_POLICY;
  if (p.pickup) return pickupPlan(p.arbiter, pol);
  const settled: Cond = { agree: { fact: 'settlement', by: ['buyer', 'seller', 'carrier'] } };
  // payout on timeout — only if "delivered" has a meeting proof: the buyer's signature received hand to hand (ADR 0012);
  // without it the courier gets nothing until the buyer confirms or the arbiter decides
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
    { to: 'seller', amount_from: from('seller', [{ fact: 'picked', by: 'seller', field: 'amount' }]), release },
    { to: 'carrier', amount_from: from('carrier'), release },
  ];
  if (p.arbiter) payouts.push({ to: 'arbiter', release: ruling, cancel: noDispute, from_deposits: true });
  if (p.arbiter && p.insurance) {
    payouts.push({ to: 'insurer', release, from_deposit: 'seller' });
    payouts.push({ to: 'seller', amount_from: { fact: 'ruling', by: 'arbiter', field: 'indemnity' }, release: ruling, cancel: noDispute, from_deposit: 'insurer' });
  }
  return {
    payer: 'buyer', payouts, dispute_event: 'disputed', settlement_event: 'settlement',
    // full refund: the shop did not hand the order over in time or the buyer cancelled the order before the handover (whoever is first in the network)
    refund_all: { any: [
      { all: [{ deadline: { ms: pol.handover_ms } }, { not: { fact: 'handed_over', by: 'seller' } }] },
      { all: [{ fact: 'cancel', by: 'buyer' }, { not: { fact: 'handed_over', by: 'seller' } }] },
    ] },
    ...(p.arbiter ? { forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' } } : {}),
  };
}

/**
 * Pickup plan: 0 — to the shop, with an arbiter 1 — the arbiter's fee (from the parties' deposits).
 * Handing out at the counter is the shop's fact `collected` with a meeting proof (near channel, ADR 0012, 0026);
 * on timeout without a dispute the payout happens only with it. A full refund — if the shop did not prepare the order (`ready`)
 * in time or the buyer did not collect it within the pickup term. "Handed out" without the buyer's proof does not prevent the refund.
 */
function pickupPlan(arbiter: boolean, pol: PlanPolicy): PlanPublic {
  const handed: Cond = { cosigned: { fact: 'collected', by: 'seller', with: 'buyer', near: true } };
  const settled: Cond = { agree: { fact: 'settlement', by: ['buyer', 'seller'] } };
  const quietly: Cond = { all: [handed, { after: { fact: 'collected', by: 'seller', ms: pol.confirm_ms } }, { not: { fact: 'disputed', by: 'buyer' } }] };
  const ruling: Cond = { fact: 'ruling', by: 'arbiter' };
  const received: Cond = { fact: 'received', by: 'buyer' };
  const release: Cond = { any: [received, quietly, settled, ...(arbiter ? [ruling] : [])] };
  const noDispute: Cond = { any: [received, quietly, settled] };
  const payouts: PlanPublic['payouts'] = [{ to: 'seller', amount_from: [...(arbiter ? [{ fact: 'ruling', by: 'arbiter', field: 'seller' }] : []), { fact: 'settlement', by: 'buyer', field: 'seller' }, { fact: 'picked', by: 'seller', field: 'amount' }], release }];
  if (arbiter) payouts.push({ to: 'arbiter', release: ruling, cancel: noDispute, from_deposits: true });
  const notTaken: Cond[] = [{ not: handed }, { not: received }];
  return {
    payer: 'buyer', payouts, dispute_event: 'disputed', settlement_event: 'settlement',
    refund_all: { any: [
      { all: [{ deadline: { ms: pol.handover_ms } }, { not: { fact: 'ready', by: 'seller' } }, ...notTaken] },
      { all: [{ deadline: { ms: pol.pickup_ms ?? DEFAULT_PICKUP_MS } }, ...notTaken] },
      // the buyer cancelled the order before it was handed out
      { all: [{ fact: 'cancel', by: 'buyer' }, ...notTaken] },
    ] },
    ...(arbiter ? { forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' } } : {}),
  };
}
export const samePlan = (a: PlanPublic, b: PlanPublic) => same(a, b);

/** Payment in the agreement terms: a shielded escrow of the network. */
export interface ChainPayment {
  mode: 'chain-escrow';
  /** Network: the did that agreements call it by (genesis.ledger), and the node to connect to. */
  chain: Did; chain_url: string; currency: string;
  plan: PlanPublic;
  /** One-time role keys of this deal — from the parties' quotes (the buyer's is their own). */
  keys: Record<string, Did>;
  /** Shielded payout addresses — from the parties' quotes. */
  pay_to: Record<string, ShieldedAddress>;
}

/** What a party states in the quote for payment through the network: the deal key and a shielded address. */
export interface ChainQuoteTerms { deal_key: Did; pay_to: ShieldedAddress }

/** Check the payment in an offer — the same for all sides: a trusted network, the plan follows the profile, our key and address are ours. */
export function checkPayment(offer: Offer, me: { role: string; quote: Quote | null; chains: Did[]; policy: PlanPolicy; arbiter: boolean; insurance: boolean; ownKey?: Did; ownPayTo?: ShieldedAddress }): ChainPayment {
  const p = (offer.terms as Body).payment as unknown as ChainPayment;
  if (!p || p.mode !== 'chain-escrow' || !me.chains.includes(p.chain)) throw new AccordError('forbidden', 'payment must go through a trusted Accord network (shielded escrow)');
  if (!samePlan(p.plan, commercePlan({ arbiter: me.arbiter, insurance: me.insurance, policy: me.policy, pickup: fulfillmentOf(offer) === 'pickup' }))) throw new AccordError('forbidden', 'the payment plan does not follow profile commerce/v1');
  const roles = Object.keys(offer.roles).sort();
  if (!same(Object.keys(p.keys ?? {}).sort(), roles)) throw new AccordError('forbidden', 'deal keys: one per role');
  const qt = me.quote?.terms as unknown as ChainQuoteTerms | undefined;
  const key = me.ownKey ?? qt?.deal_key, payTo = me.ownPayTo ?? qt?.pay_to;
  if (p.keys[me.role] !== key) throw new AccordError('forbidden', 'the key of our role is not the one in our quote');
  if (payTo && !same(p.pay_to?.[me.role], payTo)) throw new AccordError('forbidden', 'the payout address of our role is not the one in our quote');
  return p;
}

// ---------- sealed parts ----------

/** Open a sealed part with one's own key; null — not for us. */
export async function openPart<T>(x: unknown, keys: KeyPair): Promise<T | null> {
  if (!isSealed(x)) return null;
  try { return await unseal(x, keys) as T; } catch { return null; }
}
export const sealFor = (value: Json, to: Did[]) => seal(value, [...new Set(to)]) as unknown as Promise<Json>;

/** The shop's contents and prices (in the quote and in the agreement). */
export interface GoodsPart { items: Body[]; goods_total: Money; goods_max_total: Money }

// ---------- arbiter ----------

/** Default cap on the arbiter's fee: no more than 1000 ฿ (absolute — each side can check it without knowing the deal amount). */
export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 500, max: 100_000 };
export interface ArbiterPolicy { arbiters: Did[]; require_arbiter: boolean; fee_cap?: ArbiterFeeCap }
/** Seed of the draw: ids of the shop's and the delivery's quotes; with pickup there is no delivery — the word pickup stands in for it. */
export const arbiterSeed = (sellerQuote: string, carrierQuote: string | null) => `${sellerQuote}|${carrierQuote ?? 'pickup'}`;

/**
 * Filtering and the draw are the same for all sides: common arbiters → those whose fee is within the cap (max) of each
 * side → draw by lot by the quote ids. The deal amount is not needed.
 */
export function drawArbiter(input: { lists: Did[][]; caps: ArbiterFeeCap[]; fees: Map<Did, number>; seed: string }): { pool: Did[]; eligible: Did[]; pick: Did | null } {
  const pool = commonArbiters(...input.lists);
  const eligible = pool.filter(d => input.fees.has(d) && input.caps.every(c => input.fees.get(d)! <= c.max));
  return { pool, eligible, pick: pickArbiter(eligible, input.seed) };
}

/** Check the arbiter in the offer (quotes of all common arbiters are attached). Returns the fee or null. */
export function checkArbiter(offer: Offer, me: ArbiterPolicy): number | null {
  const t = offer.terms as Body;
  const pickup = fulfillmentOf(offer) === 'pickup';
  const sq = offer.quotes.find(q => q.id === t.seller_quote), cq = pickup ? null : offer.quotes.find(q => q.id === t.carrier_quote);
  if (!sq || (!pickup && !cq)) throw new AccordError('forbidden', pickup ? 'no shop quote' : 'no shop and carrier quotes');
  const st = sq.terms as Body, ct = (cq?.terms ?? null) as Body | null;
  const lists = [(st.arbiters ?? []) as Did[], ...(ct ? [(ct.arbiters ?? []) as Did[]] : []), (t.arbiter_pool ?? []) as Did[]];
  const caps = [st.arbiter_fee_cap, ...(ct ? [ct.arbiter_fee_cap] : []), t.arbiter_fee_cap].map(c => (c ?? DEFAULT_FEE_CAP) as unknown as ArbiterFeeCap);
  const fees = new Map<Did, number>();
  for (const q of (t.arbiter_quotes ?? []) as unknown as Quote[]) {
    const v = verifyQuote(q, { to: offer.author });
    if (!v.ok) throw new AccordError('forbidden', `arbiter quote: ${v.errors.join('; ')}`);
    if (fees.has(q.issuer)) throw new AccordError('forbidden', 'two quotes from one arbiter');
    fees.set(q.issuer, arbiterQuoteFee(q));
  }
  const { pool, pick } = drawArbiter({ lists, caps, fees, seed: arbiterSeed(sq.id, cq?.id ?? null) });
  if (pool.some(d => !fees.has(d))) throw new AccordError('forbidden', 'quotes from all common arbiters are required — otherwise the filtering cannot be checked');
  const arb = offer.roles.arbiter ?? null;
  if (arb !== pick) throw new AccordError('forbidden', pick ? 'the arbiter must be drawn by lot among the common ones with a suitable fee' : 'there is no suitable common arbiter — the deal goes without one');
  if (!arb) {
    if (me.require_arbiter || st.require_arbiter || ct?.require_arbiter) throw new AccordError('forbidden', 'we do not work without an arbiter, and there is no suitable common one');
    return null;
  }
  if (!me.arbiters.includes(arb)) throw new AccordError('forbidden', 'the arbiter is not on our trusted list');
  // the deposits follow the quote among the deal's quotes (feeOf): it must be the one the draw was made by
  const own = offer.quotes.filter(q => q.issuer === arb), drawn = (t.arbiter_quotes as unknown as Quote[]).find(q => q.issuer === arb)!;
  if (own.length !== 1 || own[0]!.sig !== drawn.sig) throw new AccordError('forbidden', 'the arbiter quote in the deal is not the one from the draw');
  return fees.get(arb)!;
}

export function followAccreditedArbiters(feed: TrustFeed, list: Did[]): () => void {
  const sync = () => { const now = feed.arbiters().map(a => a.did); list.splice(0, list.length, ...now); };
  sync();
  return feed.onChange(sync);
}

// ---------- insurance ----------

export interface InsuranceChoice { insurer: Did; url: string; premium_cap: ArbiterFeeCap; min_goods?: number }
/** Insurance terms from the insurer's quote (sealed for the buyer, the insurer and the shop). */
export interface InsurancePart { coverage: Money; premium: Money }

/**
 * Insurance in the offer: present only if the shop named an insurer and the deal has an arbiter.
 * keys — if the party can open the insurer's quote (buyer, shop, insurer), the amounts are checked
 * too: cover = cargo value, the premium within the shop's cap. The courier checks only the participant.
 */
export async function checkInsurance(offer: Offer, arbiterFee: number | null, keys: KeyPair | null, goods: Money | null): Promise<InsurancePart | null> {
  const t = offer.terms as Body;
  const sq = offer.quotes.find(q => q.id === t.seller_quote);
  const choice = (sq?.terms as Body | undefined)?.insurance as unknown as InsuranceChoice | undefined;
  const ins = offer.roles.insurer;
  // cargo in delivery is insured: with pickup there is no insurance
  if (!choice || arbiterFee === null || fulfillmentOf(offer) === 'pickup') {
    if (ins) throw new AccordError('forbidden', 'this deal does not provide for an insurer');
    return null;
  }
  if (ins !== choice.insurer) throw new AccordError('forbidden', 'the insurer must be the one named by the shop');
  if (['buyer', 'seller', 'carrier', 'arbiter'].some(r => offer.roles[r] === ins)) throw new AccordError('forbidden', 'the insurer cannot hold another role in the deal');
  const q = offer.quotes.find(x => x.issuer === ins);
  if (!q) throw new AccordError('forbidden', 'no insurer quote');
  if ((q.terms as Body).insured !== offer.roles.seller) throw new AccordError('forbidden', 'the insurer quote is not for this shop');
  if (!keys) return null;
  const part = await openPart<InsurancePart>((q.terms as Body).sealed, keys);
  if (!part) throw new AccordError('forbidden', 'the insurance terms do not open with our key');
  if (goods && (part.coverage.amount !== goods.amount || part.coverage.currency !== goods.currency)) throw new AccordError('forbidden', 'the cover does not equal the cargo value');
  if (!withinCap(part.premium.amount, part.coverage.amount, choice.premium_cap)) throw new AccordError('forbidden', 'the insurance premium is above the shop\'s cap');
  return part;
}

// ---------- parcel ----------

export interface Package { weight_g: number; length_mm: number; width_mm: number; height_mm: number; fragile?: boolean; storage?: Storage }
export type Storage = 'ambient' | 'cold' | 'frozen';
export interface Parcel { weight_g: number; volume_cm3: number; max_side_mm: number; fragile: boolean; storage: Storage; max_hours: number | null }
const STORAGE_RANK: Storage[] = ['ambient', 'cold', 'frozen'];

export function parcelOf(lines: { pkg: Package; units: number; max_hours?: number }[]): Parcel {
  let weight = 0, volume = 0, side = 0, fragile = false, storage: Storage = 'ambient', hours: number | null = null;
  for (const { pkg, units, max_hours } of lines) {
    weight += Math.ceil(pkg.weight_g * units);
    volume += Math.ceil(pkg.length_mm * pkg.width_mm * pkg.height_mm * units / 1000);
    side = Math.max(side, pkg.length_mm, pkg.width_mm, pkg.height_mm);
    fragile ||= !!pkg.fragile;
    if (pkg.storage && STORAGE_RANK.indexOf(pkg.storage) > STORAGE_RANK.indexOf(storage)) storage = pkg.storage;
    if (max_hours) hours = hours === null ? max_hours : Math.min(hours, max_hours);
  }
  return { weight_g: weight, volume_cm3: volume, max_side_mm: side, fragile, storage, max_hours: hours };
}

/** The carrier takes the same parcel the shop calculated (the parcel is open in the quotes). */
export function checkParcel(offer: Offer): void {
  const t = offer.terms as Body;
  const sq = offer.quotes.find(q => q.id === t.seller_quote), cq = offer.quotes.find(q => q.id === t.carrier_quote);
  if (!sq || !cq) throw new AccordError('forbidden', 'no shop and carrier quotes');
  if (!same((sq.terms as Body).parcel, (cq.terms as Body).parcel)) throw new AccordError('forbidden', 'the carrier calculated another parcel, not the one from the shop');
}

// ---------- purchase return (commerce/return/v1) ----------
export const RETURN_PROFILE = 'commerce/return/v1';
/** The shop's return rules — open in its quote and hence in the purchase agreement: how many days after the deal
 * closes a return is possible and how long to wait for the buyer to bring the goods. Goods by weight cannot be returned. */
export interface ReturnPolicy { days: number; bring_ms: number }
/** Payout number of the refund to the buyer. */
export const PAYOUT_RETURN = { buyer: 0 } as const;
/**
 * Return plan: the shop pays. The money goes to the buyer when they gave the goods back at the counter: the buyer's fact `handed_back`
 * with the shop's meeting proof (the terminal signed the acceptance over the near channel). The shop's signature stays
 * with the buyer, so the shop cannot take the goods and keep the money. Not brought in time — the money goes back to the shop.
 */
export function returnPlan(bring_ms: number): PlanPublic {
  const back: Cond = { cosigned: { fact: 'handed_back', by: 'buyer', with: 'seller', near: true } };
  return { payer: 'seller', payouts: [{ to: 'buyer', release: back }], refund_all: { all: [{ deadline: { ms: bring_ms } }, { not: back }] } } as PlanPublic;
}
