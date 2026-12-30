// Profile supply/v0 (accord-protocol/spec/domains/supply, ADR 0167): purchases between enterprises and public procurement. A tender is a
// reverse auction of the core with requirements, points and several winners; a winner gets a contract (guarantees of both sides, an
// approved sample, a schedule) and each batch is a deal of its own: money for it is locked, delivery is a meeting, lateness costs a
// part of the price known in advance. The same for both sides: copies in accord-node/examples/supply and accord-agent/examples/supply.
import { auctionOrder, canonicalBytes, fromB64u, hashId, isDid, postedTopic, ruleErrors, ruleOf, signBytes, toB64u, utf8, verifyAuctionResult, verifyBytes, verifyClosureCert, verifyDealKeyBinding, withoutSeat,
  type ArbiterFeeCap, type AuctionLot, type AuctionResult, type BidValues, type ClosureCert, type Credential, type DealKeyBinding, type Did, type Disclosure, type HashId, type Json, type KeyPair, type TrustedChain } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'supply/v0';
export const SCHEMA = 'supply', RT_TENDER = 'supply.tender', RT_AWARD = 'supply.award', RT_SUPPLIER = 'supply.supplier', RT_ANSWER = 'supply.answer', MT_ACT = 'supply.act', MT_RECEIVED = 'supply.received', MT_ASK = 'supply.ask', MT_WINNER = 'supply.winner', MT_CONSENT = 'supply.consent', MT_SUBCONTRACT = 'supply.subcontract';
/** Criterion with a meaning of its own: how soon the first batch comes (ms). What was promised in the bid becomes the term of the contract. */
export const LEAD = 'lead_ms';
export const MAX_BATCHES = 60, MAX_TIERS = 3, MAX_ITEMS = 32;
/** Hidden marks of the owners in an organization's passport: put there by the registry, which knows who they are; the organization itself may not. */
export const OWNERS = 'owners';
export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/** A claim the bidder's passport must have. value — exactly this one; without it — any, except false. */
export interface Requirement { claim: string; value?: string | number | boolean; title?: string }
/** One of several things bought together, with a price of its own: `per` units of it. */
export interface Item { title: string; unit: string; quantity: number; per: number }
/** Name of the price of an item in the values of a bid. */
export const itemName = (i: number) => `item_${i}`;
/** One of several buyers with a common tender: its part, percent; sig — its consent to these very terms. The first one is the organizer. */
export interface JointBuyer { did: Did; share: number; sig?: string }
/** What is bought and on what terms: the whole of it is known before the bids and nothing is added after them. */
export interface TenderAbout {
  v: 0; title: string; description: string; category: string;
  /** A bid is the price of `per` units; quantity — of all winners together, a multiple of per. With items: 1 of 1. */
  unit: string; quantity: number; per: number;
  /** Several things or stages: a bid names the price of each (values item_0…), its amount is the price of all of it. */
  items?: Item[];
  /** Batch k is the whole of item k: stages of a work, each with its own price. Otherwise every batch has a part of every item. */
  stages?: true;
  /** Enterprises that buy together: one tender, one price, each has its own contract for its part. */
  buyers?: JointBuyer[];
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
  /** Experience by facts: so many deals closed without a refund and without a lost dispute, since so long ago. */
  experience?: { deals: number; within_ms?: number };
  /** A price below this part of the middle one of the others (1/10000) needs a larger guarantee: whoever undercuts answers for it. */
  low?: { bp: number; guarantee_bp: number };
  /** Questions are taken until so long before the closing; every answer is published for everybody. */
  ask_ms?: number;
  /** The buyer may order so much more (a part of the quantity, 1/10000) at the same price. */
  extra_bp?: number;
  /** The price of a batch follows a public index: value / base, by cap_bp at most either way. The issuer posts the value of a month in the network. */
  index?: { issuer: Did; series: string; base: number; cap_bp: number };
  /** A part of the work may be given to others: each is named, meets the same requirements and is agreed to by the buyer. Without it the supplier does everything itself. */
  subcontract?: true;
  /** Public: marks of the owners of the buyer. Whoever has a common owner with it does not take part. */
  owners?: string[];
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
  const it = a.items;
  if (it !== undefined) {
    if (!Array.isArray(it) || !it.length || it.length > MAX_ITEMS || !it.every(x => typeof x?.title === 'string' && x.title && typeof x.unit === 'string' && x.unit && pos(x.quantity) && pos(x.per) && x.quantity % x.per === 0) || a.quantity !== 1 || a.per !== 1) e.push(`items: up to ${MAX_ITEMS} { title, unit, quantity, per }, the quantity of the whole is 1`);
    else if (!same(l.parts ?? null, it.map((x, i) => ({ name: itemName(i), count: x.quantity / x.per })))) e.push('parts of the price: one for each item');
    if (a.stages && (a.shares.length > 1 || a.buyers || a.batches?.count !== it.length)) e.push('stages: a batch for each item, one winner, one buyer');
  } else if (l.parts || a.stages) e.push('parts and stages are for items');
  if (a.experience !== undefined && !(pos(a.experience?.deals) && a.experience.deals <= 32 && (a.experience.within_ms === undefined || pos(a.experience.within_ms)))) e.push('experience: { deals up to 32, within_ms? }');
  if (a.low !== undefined && !(pos(a.low?.bp) && a.low.bp < 10_000 && pos(a.low.guarantee_bp) && a.low.guarantee_bp > (a.guarantee?.supplier_bp ?? 0) && a.low.guarantee_bp <= 10_000)) e.push('low: { bp, guarantee_bp above the ordinary one }');
  if (a.ask_ms !== undefined && !pos(a.ask_ms)) e.push('ask_ms: greater than zero');
  if (a.extra_bp !== undefined && !(bp(a.extra_bp) && a.extra_bp > 0)) e.push('extra_bp: up to 5000');
  if (a.index !== undefined && !(isDid(a.index?.issuer) && typeof a.index.series === 'string' && a.index.series && pos(a.index.base) && bp(a.index.cap_bp) && a.index.cap_bp > 0)) e.push('index: { issuer, series, base, cap_bp up to 5000 }');
  if (a.owners !== undefined && !(a.public && Array.isArray(a.owners) && a.owners.every(x => typeof x === 'string'))) e.push('owners: marks of the owners of a public buyer');
  if (a.buyers !== undefined) {
    const b2 = a.buyers;
    if (!Array.isArray(b2) || b2.length < 2 || b2.length > 16 || !b2.every(x => isDid(x?.did) && pos(x.share)) || new Set(b2.map(x => x.did)).size !== b2.length || b2.reduce((n, x) => n + x.share, 0) !== 100 || a.for !== undefined) e.push('buyers: from 2 to 16 different ones, 100 in all, each buys for itself');
    else if (!b2.every(x => consentOk(l, x))) e.push('buyers: each signs its consent to these terms');
  }
  const lead = l.score?.criteria.find(c => c.name === LEAD);
  if (lead && !(lead.best < lead.worst && lead.best > 0)) e.push('lead_ms: sooner is better');
  if (lead?.judged) e.push('lead_ms is promised, not judged');
  if (!e.length && !a.stages && a.shares.some((_, i) => (a.buyers ?? [undefined]).some(b => shareOf(a, i, b?.did).some(q => q.some((x, n) => x < itemsOf(a)[n]!.per))))) e.push('a batch would be smaller than per');
  return e;
}
export const itemsOf = (a: TenderAbout): Item[] => a.items ?? [{ title: a.title, unit: a.unit, quantity: a.quantity, per: a.per }];
/** Whole lots by weights: rounded down, one of the remainder to each from the first. */
const split = (n: number, w: number[]): number[] => { const all = w.reduce((x, y) => x + y, 0), fl = w.map(x => Math.floor(n * x / all)); let rest = n - fl.reduce((x, y) => x + y, 0); return fl.map(x => x + (rest-- > 0 ? 1 : 0)); };
/** Batches of a place for a buyer: how much of each item. The sum over all buyers, places and batches is the quantity of the tender. */
export function shareOf(a: TenderAbout, slot: number, buyer?: Did): number[][] {
  const n = a.batches.count, who = a.buyers ? a.buyers.findIndex(b => b.did === buyer) : 0;
  if (who < 0) throw new Error('this buyer is not in the tender');
  return itemsOf(a).map((it, i) => {
    if (a.stages) return Array.from({ length: n }, (_, k) => k === i ? it.quantity : 0);
    const mine = split(split(it.quantity / it.per, (a.buyers ?? [{ share: 1 }]).map(b => b.share))[who]!, a.shares)[slot]!;
    return split(mine, Array.from({ length: n }, () => 1)).map(x => x * it.per);
  }).reduce<number[][]>((rows, col) => rows.map((r, k) => [...r, col[k]!]), Array.from({ length: n }, () => []));
}
/** Extra quantities are whole lots within extra_bp of the contract, all orders together. */
export function extraErrors(a: TenderAbout, slot: number, buyer: Did | undefined, before: number[][], q: number[]): string[] {
  const its = itemsOf(a), all = shareOf(a, slot, buyer), sum = (x: number[][], i: number) => x.reduce((n, r) => n + r[i]!, 0);
  if (!a.extra_bp || a.stages) return ['the contract has no extra quantity'];
  if (!Array.isArray(q) || q.length !== its.length || !q.every((x, i) => Number.isSafeInteger(x) && x >= 0 && x % its[i]!.per === 0) || !q.some(x => x > 0)) return ['extra: whole lots of each item'];
  return its.some((_, i) => (sum(before, i) + q[i]!) * 10_000 > sum(all, i) * a.extra_bp!) ? [`more than ${a.extra_bp / 100}% above the contract`] : [];
}

// ---------- several buyers ----------

const CONSENT = utf8('accord/supply-joint/v1\n');
/** What each buyer agrees to: the whole lot without the signatures. */
const consentBytes = (l: AuctionLot): Uint8Array => { const a = l.about as unknown as TenderAbout; const b = canonicalBytes({ ...l, about: { ...a, buyers: a.buyers!.map(({ did, share }) => ({ did, share })) } } as unknown as Json), out = new Uint8Array(CONSENT.length + b.length); out.set(CONSENT); out.set(b, CONSENT.length); return out; };
export const signConsent = (keys: KeyPair, l: AuctionLot): string => toB64u(signBytes(keys, consentBytes(l)));
const consentOk = (l: AuctionLot, b: JointBuyer): boolean => { try { return typeof b.sig === 'string' && verifyBytes(b.did, fromB64u(b.sig), consentBytes(l), { live: true }); } catch { return false; } };

// ---------- who may take part ----------

/** A closed deal of the bidder: the network's certificate and the bidder's own link to the key of its role in it. */
export interface PastDeal { cert: ClosureCert; link: DealKeyBinding }
/** How many of the deals shown count: different, closed since then, without a refund and without a lost dispute. */
export function pastDeals(who: Did, shown: unknown, chains: TrustedChain[], since = 0): number {
  const ok = new Set<string>();
  for (const x of Array.isArray(shown) ? (shown as PastDeal[]).slice(0, 64) : []) {
    const c = verifyClosureCert(x?.cert, chains), l = verifyDealKeyBinding(x?.link);
    if (!c.ok || !l || l.issuer !== who || c.closure.closed_at < since || c.closure.refunded) continue;
    const role = Object.entries(c.closure.keys).find(([, k]) => k === l.deal_key)?.[0];
    if (role && !c.closure.forfeit.includes(role)) ok.add(c.closure.agreement);
  }
  return ok.size;
}
/** What a bidder shows to the buyer, sealed. files — of the proposal the commission judges. */
export interface Evidence { passport: BundleT; deals?: PastDeal[]; proposal?: { text: string; files: { name: string; data: string }[] } }
/** A subcontractor's consent: for this contract and this part, with what the tender requires, sealed for the buyer. */
export interface Consent { contract: HashId; supplier: Did; part: string; evidence: Json; by: Did; sig: string }
const NOTE = 'accord/supply-subcontract/v1\n';
const noteBytes = (c: Omit<Consent, 'sig'>) => utf8(NOTE + hashId(c as unknown as Json));
export const signedNote = (keys: KeyPair, c: Omit<Consent, 'by' | 'sig'>): Consent => { const u = { ...c, by: keys.did }; return { ...u, sig: toB64u(signBytes(keys, noteBytes(u))) }; };
export function consentOkFor(c: Consent, contract: HashId, supplier: Did): boolean {
  try { const { sig, ...u } = c; return c.contract === contract && c.supplier === supplier && c.by !== supplier && typeof c.part === 'string' && verifyBytes(c.by, fromB64u(sig), noteBytes(u), { live: true }); } catch { return false; }
}
const marks = (x: unknown): string[] => Array.isArray(x) ? x.filter((y): y is string => typeof y === 'string') : [];
export const commonOwner = (a: unknown, b: unknown): boolean => marks(a).some(x => marks(b).includes(x));
/** Bids linked by common owners, also through a third one: the same mark for all of them. */
export function ownerGroups(of: Record<string, unknown>): Record<string, string> {
  const left = Object.keys(of), out: Record<string, string> = {};
  while (left.length) {
    const g = [left.shift()!];
    for (const x of g) for (let i = left.length - 1; i >= 0; i--) if (commonOwner(of[x], of[left[i]!])) g.push(...left.splice(i, 1));
    if (g.length > 1) for (const x of g) out[x] = `owner_${g[0]!.slice(-12)}`;
  }
  return out;
}
/** Why a bidder does not take part in a tender; null — it does. Decided only by what was announced. */
export function admissionError(l: AuctionLot, claims: Record<string, Json>, deals: number): string | null {
  const a = l.about as unknown as TenderAbout;
  if ((l.one_per_group || a.owners) && !Array.isArray(claims[OWNERS])) return 'the marks of the owners in the passport are not shown';
  if (a.owners && commonOwner(a.owners, claims[OWNERS])) return 'the bidder has a common owner with the buyer';
  if (a.experience && deals < a.experience.deals) return `experience is required: ${a.experience.deals} deals, shown ${deals}`;
  return requirementError(a.require, claims);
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

/** guarantees — of the supplier and of the buyer; per_prices — of `per` units of each item; total — of all batches; low — the price was suspiciously low. */
export interface ContractPrice { currency: string; per_prices: number[]; total: number; supplier: number; buyer: number; low?: true }
export const priceOf = (a: TenderAbout, prices: number[], q: number[]): number => itemsOf(a).reduce((n, it, i) => n + q[i]! / it.per * prices[i]!, 0);
/** The price is far below the middle one of the other bids taking part; with fewer than two others there is nothing to compare with. */
export function isLow(a: TenderAbout, r: AuctionResult, deal: string): boolean {
  const order = auctionOrder(r.bids, ruleOf(r)), mine = order.find(b => b.deal === deal)?.amount, others = order.filter(b => b.deal !== deal).map(b => b.amount!).sort((x, y) => x - y);
  return !!a.low && mine !== undefined && others.length >= 2 && mine! * 10_000 < others[Math.floor((others.length - 1) / 2)]! * a.low.bp;
}
/** The contract of a place by the result: the prices are those of the bid. */
export function contractPrice(a: TenderAbout, slot: number, currency: string, bid: { amount: number; values?: BidValues }, low = false, buyer?: Did): ContractPrice {
  const per_prices = a.items ? a.items.map((_, i) => bid.values![itemName(i)]!) : [bid.amount], total = shareOf(a, slot, buyer).reduce((n, q) => n + priceOf(a, per_prices, q), 0), part = (x: number) => Math.max(1, Math.floor(total * x / 10_000));
  return { currency, per_prices, total, supplier: part(low ? a.low!.guarantee_bp : a.guarantee.supplier_bp), buyer: part(a.guarantee.buyer_bp), ...(low ? { low: true as const } : {}) };
}
/** Month of the index, and what is posted for it: { value }. */
export const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7);
export const indexTopic = (series: string, month: string): HashId => postedTopic({ supply_index: { series, month } });
/** The latest value of the index in the network: of this month, or of the one before it while this one is not posted yet. */
export async function readIndex(net: { proven(key: string[]): Promise<unknown> }, a: TenderAbout, now = Date.now()): Promise<{ month: string; value: number }> {
  const m = new Date(now), prev = Date.UTC(m.getUTCFullYear(), m.getUTCMonth() - 1, 1);
  for (const month of [monthOf(now), monthOf(prev)]) {
    const v = (await net.proven(['posted', a.index!.issuer, indexTopic(a.index!.series, month)]) as { values?: { value?: unknown } } | null)?.values?.value;
    if (Number.isSafeInteger(v) && (v as number) > 0) return { month, value: v as number };
  }
  throw new Error('the index of the contract is not posted');
}
/** A price by the index, whole and within the cap. */
export function indexed(a: TenderAbout, total: number, value: number): number {
  const x = a.index!, cap = (bp: number) => Math.floor(total * bp / 10_000);
  return Math.min(cap(10_000 + x.cap_bp), Math.max(cap(10_000 - x.cap_bp), Number(BigInt(total) * BigInt(value) / BigInt(x.base))));
}
export const leadOf = (a: TenderAbout, values?: BidValues) => values?.[LEAD] ?? a.batches.lead_ms;
/** The contract ends by itself: the schedule, a lost batch, a check and as much again as a batch takes. */
export const contractEnd = (a: TenderAbout, lead: number) => (a.sample_ms ?? 0) + 2 * lead + a.batches.count * a.batches.every_ms + a.late.drop_ms + 2 * a.accept_ms + (a.extra_bp ? lead + a.late.drop_ms + a.accept_ms : 0);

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
export interface SupplyAct { kind: 'sample' | 'batch'; contract: HashId; batch?: number; /** Of each item. */ quantity: number[]; summary: string; sample?: string; parcel?: HashId; /** Who has done it, if not the supplier itself: a subcontractor the buyer has agreed to. */ by?: Did; files: { name: string; id: string }[]; at: string }
export const actHash = (a: SupplyAct): string => hashId(a as unknown as Json);

// ---------- quotes ----------

interface QuoteBase { credential: BundleT; arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true; deal_key: Did; pay_to: ShieldedAddress; price: Json }
/** price is sealed for the two sides: ContractPrice. tender — the lot, about — the digest of its terms, slot — the winner's place. */
export interface ContractQuoteTerms extends QuoteBase { kind: 'contract'; tender: string; about: HashId; /** The deal of the bid that has won. */ bid: HashId; slot: number; lead_ms: number; values?: BidValues }
/** price is sealed: { currency, total }. */
export interface BatchQuoteTerms extends QuoteBase { kind: 'batch'; contract: HashId; batch: number; quantity: number[]; due_at: number; sample?: string; /** Above the contract. */ extra?: true; /** The value of the index the price is by. */ index?: { month: string; value: number } }
export interface SupplyPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
export const aboutHash = (l: AuctionLot): HashId => hashId(l as unknown as Json);
export const same = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));
export const planIs = (p: SupplyPayment | undefined, want: PlanPublic) => !!p && same(withoutSeat(p.plan as never), want);
