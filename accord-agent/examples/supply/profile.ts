// Profile supply/v0 (accord-protocol/spec/domains/supply, ADR 0167): purchases between enterprises and public procurement. A tender is a
// reverse auction of the core with requirements, points and several winners; a winner gets a contract (guarantees of both sides, an
// approved sample, a schedule) and each batch is a deal of its own: money for it is locked, delivery is a meeting, lateness costs a
// part of the price known in advance. The same for both sides: copies in accord-node/examples/supply and accord-agent/examples/supply.
import { canonicalBytes, hashId, isDid, ruleErrors, ruleOf, toB64u, verifyAuctionResult, withoutSeat,
  type ArbiterFeeCap, type AuctionLot, type AuctionResult, type BidValues, type Credential, type Did, type Disclosure, type HashId, type Json } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'supply/v0';
export const SCHEMA = 'supply', RT_TENDER = 'supply.tender', RT_AWARD = 'supply.award', RT_SUPPLIER = 'supply.supplier', MT_ACT = 'supply.act', MT_RECEIVED = 'supply.received';
/** Criterion with a meaning of its own: how soon the first batch comes (ms). What was promised in the bid becomes the term of the contract. */
export const LEAD = 'lead_ms';
export const MAX_BATCHES = 60, MAX_TIERS = 3;
export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/** A claim the bidder's passport must have. value — exactly this one; without it — any, except false. */
export interface Requirement { claim: string; value?: string | number | boolean; title?: string }
/** What is bought and on what terms: the whole of it is known before the bids and nothing is added after them. */
export interface TenderAbout {
  v: 0; title: string; description: string; category: string;
  /** A bid is the price of `per` units; quantity — of all winners together, a multiple of per. */
  unit: string; quantity: number; per: number;
  /** Parts of the quantity by places, percent; as many as there are winners. */
  shares: number[];
  /** Batches of each winner: how many, every how long, how soon the first one (a bid with the criterion lead_ms promises its own). */
  batches: { count: number; every_ms: number; lead_ms: number };
  /** Lateness: after so long the supplier loses this part of the price of the batch; after drop_ms the batch falls through. */
  late: { tiers: { after_ms: number; bp: number }[]; drop_ms: number };
  /** Time to check a delivered batch: silence accepts it. */
  accept_ms: number;
  /** A sample is approved before the first batch, within this time. */
  sample_ms?: number;
  /** Guarantees of the contract: a part of its price from each side. */
  guarantee: { supplier_bp: number; buyer_bp: number };
  require: Requirement[];
  /** Titles of the criteria for people. */
  criteria?: Record<string, string>;
  /** Who brings the goods; without it nothing is carried — a service: the result is handed in as an act with files. The buyer — it collects them at the supplier's, and that is the delivery. By own transport or by a delivery service — that side decides by itself. */
  delivery?: 'supplier' | 'buyer';
  /** Where the goods go, in general; the address is in the contract. A service may have none. */
  place?: string;
  /** In whose name it is bought (an enterprise; the buyer has its power of attorney). */
  for?: Did;
  /** Public procurement: refusals are in the result, the award with all bids and names is published. */
  public?: true;
  /** Public: so long after the result no contract is concluded — the time to dispute a refusal. */
  standstill_ms?: number;
}
const pos = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) > 0;
const bp = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0 && (x as number) <= 5_000;

/** What is wrong with a tender: the buyer does not open such a one, a supplier does not bid in it. */
export function tenderErrors(l: AuctionLot): string[] {
  const a = l.about as unknown as TenderAbout | undefined, e = [...ruleErrors(l)];
  if (!l.reverse) e.push('a tender is a reverse auction');
  if (!a || a.v !== 0 || ![a.title, a.description, a.category, a.unit, ...(a.delivery !== undefined || a.place !== undefined ? [a.place] : [])].every(x => typeof x === 'string' && x.length > 0)) return [...e, 'about: title, description, category, unit; place, if something is delivered'];
  if (!pos(a.quantity) || !pos(a.per) || a.quantity % a.per) e.push('quantity is a multiple of per');
  if (!Array.isArray(a.shares) || a.shares.length !== (l.winners ?? 1) || !a.shares.every(pos) || a.shares.reduce((x, y) => x + y, 0) !== 100 || a.shares.some((x, i) => i > 0 && x > a.shares[i - 1]!)) e.push('shares: one for each winner, not growing, 100 in all');
  const b = a.batches, t = a.late;
  if (!b || !pos(b.count) || b.count > MAX_BATCHES || !pos(b.every_ms) || !pos(b.lead_ms)) e.push(`batches: { count up to ${MAX_BATCHES}, every_ms, lead_ms }`);
  if (!t || !pos(t.drop_ms) || !Array.isArray(t.tiers) || t.tiers.length > MAX_TIERS || !t.tiers.every((x, i) => Number.isSafeInteger(x?.after_ms) && x.after_ms >= (i ? t.tiers[i - 1]!.after_ms + 1 : 0) && x.after_ms < t.drop_ms && bp(x.bp) && x.bp > 0) || t.tiers.reduce((n, x) => n + x.bp, 0) > 5_000) e.push(`late: { tiers: up to ${MAX_TIERS} growing in time, half of the price at most, drop_ms after them }`);
  if (a.delivery !== undefined && a.delivery !== 'supplier' && a.delivery !== 'buyer') e.push('delivery: who brings the goods, supplier or buyer; nothing for a service');
  if (!pos(a.accept_ms) || (a.sample_ms !== undefined && !pos(a.sample_ms))) e.push('accept_ms, sample_ms: greater than zero');
  if (!a.guarantee || !bp(a.guarantee.supplier_bp) || !bp(a.guarantee.buyer_bp) || !a.guarantee.supplier_bp || !a.guarantee.buyer_bp) e.push('guarantee: from both sides, up to half of the price');
  if (!Array.isArray(a.require) || a.require.length > 16 || !a.require.every(r => typeof r?.claim === 'string' && r.claim)) e.push('require: a list of claims');
  if (a.for !== undefined && !isDid(a.for)) e.push('for: a did');
  if (!!a.public !== !!l.open) e.push('in public procurement refusals are in the result (open), otherwise a bidder is refused at once');
  if (a.public ? !(pos(a.standstill_ms) && a.standstill_ms! < l.pay_ms / 2) : a.standstill_ms !== undefined) e.push('standstill_ms: in public procurement, shorter than half of pay_ms');
  const lead = l.score?.criteria.find(c => c.name === LEAD);
  if (lead && !(lead.best < lead.worst && lead.best > 0)) e.push('lead_ms: sooner is better');
  if (!e.length && a.shares.some((_, i) => shareOf(a, i).some(q => q < a.per))) e.push('a batch would be smaller than per');
  return e;
}
/** Batches of a place: quantities in whole `per`, remainders go to the first ones. The sum over all places is the quantity of the tender. */
export function shareOf(a: TenderAbout, slot: number): number[] {
  const lots = a.quantity / a.per, floor = a.shares.map(s => Math.floor(lots * s / 100));
  const mine = floor[slot]! + (slot < lots - floor.reduce((x, y) => x + y, 0) ? 1 : 0), n = a.batches.count;
  return Array.from({ length: n }, (_, k) => (Math.floor(mine / n) + (k < mine % n ? 1 : 0)) * a.per);
}
/** Which requirement the claims do not meet; null — all are met. */
export function requirementError(require: Requirement[], claims: Record<string, Json>): string | null {
  const no = require.find(r => r.value !== undefined ? claims[r.claim] !== r.value : claims[r.claim] === undefined || claims[r.claim] === false || claims[r.claim] === null);
  return no ? `${no.title ?? no.claim} is required` : null;
}

// ---------- award of a public tender ----------

export interface Award { code: string; result: string; bidders: { deal: string; did: Did; name: string }[] }
/** Anyone can check: the result is of this buyer and this lot, by the rule announced before the bids; every bid has a name. */
export function awardErrors(buyer: Did, lot: AuctionLot, a: Award): string[] {
  let r: AuctionResult;
  try { r = JSON.parse(a.result) as AuctionResult; } catch { return ['award: the result cannot be read']; }
  const v = verifyAuctionResult(r, { organizer: buyer, lot: lot.lot, rule: ruleOf(lot) });
  if (!v.ok) return v.errors;
  return v.result.bids.every(b => a.bidders.some(x => x.deal === b.deal && isDid(x.did))) ? [] : ['award: a bid has no bidder'];
}

// ---------- contract ----------

/** guarantees — of the supplier and of the buyer; total — of all batches. */
export interface ContractPrice { currency: string; per_price: number; total: number; supplier: number; buyer: number }
export const contractPrice = (a: TenderAbout, slot: number, currency: string, per_price: number): ContractPrice => {
  const total = shareOf(a, slot).reduce((n, q) => n + q / a.per, 0) * per_price, part = (x: number) => Math.max(1, Math.floor(total * x / 10_000));
  return { currency, per_price, total, supplier: part(a.guarantee.supplier_bp), buyer: part(a.guarantee.buyer_bp) };
};
export const leadOf = (a: TenderAbout, values?: BidValues) => values?.[LEAD] ?? a.batches.lead_ms;
/** The contract ends by itself: the schedule, a lost batch, a check and as much again as a batch takes. */
export const contractEnd = (a: TenderAbout, lead: number) => (a.sample_ms ?? 0) + 2 * lead + a.batches.count * a.batches.every_ms + a.late.drop_ms + 2 * a.accept_ms;

const D = { any: [{ fact: 'disputed', by: 'buyer' }, { fact: 'disputed', by: 'supplier' }] };
const ruling = { fact: 'ruling', by: 'arbiter' };
const from = (field: string) => ({ fact: 'ruling', by: 'arbiter', field });
/** Payouts of the contract: the buyer's guarantee, the supplier's guarantee, the arbiter. */
export const CONTRACT = { buyer_guarantee: 0, supplier_guarantee: 1, arbiter: 2 } as const;
/**
 * The contract holds only the guarantees. Whoever withdraws loses theirs to the other side; so does a supplier who has not shown a
 * sample in time. A sample not approved in time ends the contract without a loss for anybody. Both have finished, or the time is up — all goes back.
 */
export function contractPlan(a: TenderAbout, price: ContractPrice, lead: number): PlanPublic {
  const sup = { fact: 'withdraw', by: 'supplier' }, buy = { fact: 'withdraw', by: 'buyer' }, T = a.sample_ms ? { deadline: { ms: a.sample_ms } } : null;
  const shown = { fact: 'sample', by: 'supplier' }, approved = { fact: 'approved', by: 'buyer' };
  const lostS = { any: [sup, ...(T ? [{ all: [T, { not: shown }] }] : [])] };
  const over = { any: [{ all: [{ fact: 'finished', by: 'buyer' }, { fact: 'finished', by: 'supplier' }] }, { deadline: { ms: contractEnd(a, lead) } }, ...(T ? [{ all: [T, shown, { not: approved }] }] : [])] };
  const calm = { not: D };
  return {
    payer: 'buyer',
    payouts: [
      { to: 'supplier', amount_from: from('buyer_guarantee'), release: { any: [{ all: [buy, { not: lostS }, calm] }, ruling] }, cancel: { all: [{ any: [lostS, over] }, calm] } },
      { to: 'buyer', from_deposit: 'supplier', amount_from: from('supplier_guarantee'), release: { any: [{ all: [lostS, { not: buy }, calm] }, ruling] }, cancel: { all: [{ any: [buy, over] }, calm] } },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { all: [calm, { any: [buy, lostS, over] }] } },
    ],
    // the supplier has not put its guarantee in time: there is no contract
    refund_all: { all: [{ deadline: { ms: a.accept_ms } }, { not: { deposited: { by: 'supplier', min: price.supplier } } }, calm] },
    dispute_event: 'disputed',
    forfeit_from: from('forfeit'),
  } as unknown as PlanPublic;
}

// ---------- batch ----------

/** Lines of the price: what is paid in any case, then the parts lost with lateness. */
export function batchLines(a: TenderAbout, total: number): number[] {
  const tiers = a.late.tiers.map(t => Math.max(1, Math.floor(total * t.bp / 10_000)));
  return [total - tiers.reduce((x, y) => x + y, 0), ...tiers];
}
export const batchArbiter = (a: TenderAbout) => 1 + a.late.tiers.length;
/** Field of the arbiter's ruling for a line of the price. */
export const partField = (i: number) => `part_${i}`;
/**
 * A batch: delivered only with the buyer's signature under the act (so the time of delivery cannot be argued about) — given at a meeting with the supplier, or, when
 * a delivery service brings it, for a parcel the buyer has signed for (parcel/v0). It is paid when accepted or by silence after the
 * check. When the buyer collects the goods, the supplier says `ready`: after it nothing is late, and goods not collected within drop_ms are paid. A part of the price goes back at the moment its time has come and the batch is not here.
 */
export function batchPlan(a: TenderAbout, due_at: number): PlanPublic {
  // a service has nothing to sign for at a gate: the supplier hands the result in, the buyer checks it and disputes if it is not there
  const here = a.delivery ? { cosigned: { fact: 'delivered', by: 'supplier', with: 'buyer' } } : { fact: 'delivered', by: 'supplier' };
  const ready = { fact: 'ready', by: 'supplier' }, accepted0 = { fact: 'accepted', by: 'buyer' }, delivered = { any: [here, accepted0] }, calm = { not: D };
  const accepted = { any: [accepted0, { all: [here, { after: { fact: 'delivered', by: 'supplier', ms: a.accept_ms } }, calm] },
    ...(a.delivery === 'buyer' ? [{ all: [ready, { after: { fact: 'ready', by: 'supplier', ms: a.late.drop_ms } }, { not: { fact: 'stop', by: 'supplier' } }, calm] }] : [])] };
  const missed = (ms: number) => ({ all: [{ time: { at: due_at + ms } }, { not: a.delivery === 'buyer' ? { any: [delivered, ready] } : delivered }, calm] });
  const dropped = { any: [{ all: [{ fact: 'stop', by: 'supplier' }, { not: delivered }, calm] }, missed(a.late.drop_ms)] };
  return {
    payer: 'buyer',
    payouts: [
      { to: 'supplier', amount_from: from(partField(0)), release: { any: [accepted, ruling] }, cancel: dropped },
      ...a.late.tiers.map((t, i) => ({ to: 'supplier', amount_from: from(partField(i + 1)), release: { any: [accepted, ruling] }, cancel: { any: [dropped, missed(t.after_ms)] } })),
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { all: [calm, { any: [accepted, dropped] }] } },
    ],
    refund_all: dropped,
    dispute_event: 'disputed',
    forfeit_from: from('forfeit'),
  } as unknown as PlanPublic;
}
/** A parcel (profile parcel/v0) has done its part for a batch: the buyer has signed for it, or, when the buyer collects, its delivery service has taken it from the supplier. */
export const handedOver = (a: TenderAbout, parcel: { event: string; role: string; data?: unknown }[]): boolean => parcel.some(f => f.event === 'passed'
  && (a.delivery === 'buyer' ? f.role === 'sender' : (f.data as { cosign?: { role?: unknown } } | null)?.cosign?.role === 'recipient'));
/** When batch k is due: by the schedule from the start; ordered later than that allows — the promised time from the order. */
export const dueAt = (a: TenderAbout, lead: number, start: number, k: number, ordered: number) => Math.max(start + lead + k * a.batches.every_ms, ordered + lead);
/** What has been brought (or shown as a sample): the hash is in the facts. sample — the approved one this batch must match; parcel — the deal with the
 * delivery service that brings it (profile parcel/v0). */
export interface SupplyAct { kind: 'sample' | 'batch'; contract: HashId; batch?: number; quantity: number; summary: string; sample?: string; parcel?: HashId; files: { name: string; id: string }[]; at: string }
export const actHash = (a: SupplyAct): string => hashId(a as unknown as Json);

// ---------- quotes ----------

interface QuoteBase { credential: BundleT; arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true; deal_key: Did; pay_to: ShieldedAddress; price: Json }
/** price is sealed for the two sides: ContractPrice. tender — the lot, about — the digest of its terms, slot — the winner's place. */
export interface ContractQuoteTerms extends QuoteBase { kind: 'contract'; tender: string; about: HashId; slot: number; lead_ms: number; values?: BidValues }
/** price is sealed: { currency, total }. */
export interface BatchQuoteTerms extends QuoteBase { kind: 'batch'; contract: HashId; batch: number; quantity: number; due_at: number; sample?: string }
export interface SupplyPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
export const aboutHash = (l: AuctionLot): HashId => hashId(l as unknown as Json);
export const same = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));
export const planIs = (p: SupplyPayment | undefined, want: PlanPublic) => !!p && same(withoutSeat(p.plan as never), want);
