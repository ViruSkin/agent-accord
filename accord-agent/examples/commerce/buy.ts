// Example: a purchase with delivery or pickup (profile commerce/v1). Each party sees only its own part:
// contents and prices — the shop, delivery price — the courier, address — the courier. Payment is shielded escrow of the Accord Network.
// Three steps that can be called separately (the gateway does so for external AI agents):
//   quotePurchase  — the shop's quote and the best delivery to the buyer's zone;
//   executePurchase — the agreement and locking the payment in the network (lines to the shop and the carrier);
//   buy            — all at once: search, choosing the cheapest variant with delivery, purchase.
import { seal, unseal, isSealed, distanceM, arbiterQuoteFee, pickArbiter, commonArbiters, withinCap, type Did, type Json, type Quote, type ArbiterFeeCap, type HashId, type KeyPair, type DocumentPresentation } from 'accord-core';
import type { ShieldedAddress } from '../../../accord-chain/src/index.ts';
import { Agent, type QueryTemplate, type Hit } from '../../src/index.ts';
import { commercePlan, arbiterPayout, type PlanPolicy, type Fulfillment } from './plan.ts';

export const PROFILE = 'commerce/v1';
type Geo = { lat_e6: number; lon_e6: number };
type Money = { amount: number; currency: string };
type Body = Record<string, Json>;

/** What the shop's quote reveals to the buyer. */
export interface GoodsPart { items: Body[]; goods_total: Money; goods_max_total: Money }
/** A party's quote for payment through the network: a one-time deal key and a shielded address. */
type ChainQuote = { deal_key: Did; pay_to: ShieldedAddress };

export interface PurchaseQuote {
  seller: { did: Did; url: string; quote: Quote; goods: GoodsPart };
  /** Delivery; null — pickup. */
  carrier: { did: Did; url: string; quote: Quote; price: Money } | null;
  fulfillment: Fulfillment;
  /** The arbiter drawn by lot from those common to all parties, and its quote (fee). null — a deal without an arbiter. */
  arbiter: { did: Did; url: string; quote: Quote } | null;
  arbiterPool: Did[];
  arbiterQuotes: Quote[];
  arbiterFeeCap: ArbiterFeeCap;
  /** The cargo insurer named by the shop, its quote and terms. The buyer does not pay for the insurance. */
  insurance: { did: Did; url: string; quote: Quote; premium: Money; coverage: Money } | null;
  summary: { title: string; sku: string; quantity: number; fulfillment: Fulfillment; ship_from: string; goods_max: Money; delivery: Money; total_max: Money; eta_hours: number; reserved_until: string; arbiter: Did | null; arbiter_fee: Money | null; insured: { insurer: Did; coverage: Money } | null;
    /** Pickup: the location (name, address, hours, coordinates) and the distance from the buyer's zone. */
    pickup_at?: Body; pickup_distance_m?: number };
}

const variantPrice = (h: Hit, i: number) => ((h.record.body as Body).variants as unknown as { price: Money }[])[i]!.price.amount;
async function open<T>(x: unknown, keys: KeyPair): Promise<T> {
  if (!isSealed(x)) throw new Error('expected sealed terms');
  return await unseal(x, keys) as T;
}

/**
 * The shop's quote against what we asked for and the shop's own signed listing: one item, this variant and quantity, no dearer
 * than published, the amounts add up. The quote is sealed, so nobody but us would notice another item or price in it.
 */
export function checkGoods(goods: GoodsPart, listing: Body, variant: number, quantity: number): void {
  const l = listing as unknown as { product_code: string; sale_unit: string; measure?: { tolerance_pct?: number }; variants: { sku: string; price: Money }[] }, v = l.variants[variant]!;
  const it = (goods.items ?? [])[0] as unknown as { product_code: string; sku: string; quantity: number; unit_price: Money; total: Money; max_total: Money } | undefined;
  if (!it || goods.items.length !== 1 || it.product_code !== l.product_code || it.sku !== v.sku || it.quantity !== quantity) throw new Error('the shop quoted something other than what we asked for');
  const cur = v.price.currency, price = it.unit_price?.amount, weight = l.sale_unit === 'weight';
  if (!Number.isSafeInteger(price) || price < 0 || price > v.price.amount || [it.unit_price, it.total, it.max_total, goods.goods_total, goods.goods_max_total].some(m => m?.currency !== cur)) throw new Error('the price in the quote is not the one in the listing');
  const total = weight ? Math.ceil(price * quantity / 1000) : price * quantity, max = weight ? Math.ceil(total * (100 + (l.measure?.tolerance_pct ?? 0)) / 100) : total;
  if (it.total.amount !== total || goods.goods_total.amount !== total || it.max_total.amount !== goods.goods_max_total.amount || !(goods.goods_max_total.amount >= total && goods.goods_max_total.amount <= max)) throw new Error('the amounts in the quote do not add up');
}

export interface ArbiterChoice {
  trusted: { did: Did; url: string }[];
  require?: boolean;
  /** How much the buyer is ready to pay the arbiter if they lose a dispute (max is an absolute cap seen by all parties). */
  fee_cap?: ArbiterFeeCap;
}
export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 500, max: 100_000 };

export async function quotePurchase(agent: Agent, input: { hit: Hit; variant: number; quantity: number; zone: Geo; schema: string; arbiters: ArbiterChoice; fulfillment?: Fulfillment; service?: 'standard' | 'express'; carrierRadiusM?: number; pickupRadiusM?: number;
  /** The person's documents for items sold against a document (for example, a prescription): only the required fields (ADR 0014). */
  documents?: DocumentPresentation[]; log?: (s: string) => void }): Promise<PurchaseQuote> {
  if (input.fulfillment === 'pickup') return quotePickup(agent, input);
  const log = input.log ?? (() => {});
  const { hit } = input;
  if (!hit.url) throw new Error("the shop's address is unknown");
  const lb = hit.record.body as Body;
  const variant = (lb.variants as unknown as { sku: string }[])[input.variant];
  if (!variant) throw new Error('no such variant');
  const sq = await agent.deals.requestQuote(hit.author, hit.url, { items: [{ product_code: lb.product_code as string, sku: variant.sku, quantity: input.quantity }], ...(input.documents ? { documents: input.documents as unknown as Json } : {}) });
  const st = sq.terms as Body;
  const goods = await open<GoodsPart>(st.goods, agent.keys);            // contents and prices are sealed to us
  checkGoods(goods, lb, input.variant, input.quantity);
  const from = st.ship_from as Body;
  const parcel = st.parcel as unknown as { weight_g: number; max_side_mm: number; fragile: boolean; storage: string };
  const filters = [
    { path: 'max_weight_g', op: 'range' as const, min: parcel.weight_g },
    { path: 'max_side_mm', op: 'range' as const, min: parcel.max_side_mm },
    ...(parcel.fragile ? [{ path: 'fragile', op: 'eq' as const, value: true }] : []),
    ...(parcel.storage !== 'ambient' ? [{ path: 'storage', op: 'eq' as const, value: parcel.storage }] : []),
  ];
  const { hits: carriers } = await agent.searchEverywhere({ schema: input.schema, type: 'commerce.carrier', filters, near: { ...(from.geo as unknown as Geo), radius_m: input.carrierRadiusM ?? 50_000 } });
  const quotes: { c: Hit; q: Quote; price: Money }[] = [];
  const refused: string[] = [];
  for (const c of carriers) {
    const z = (c.record.body as Body).zone as unknown as { center: Geo; radius_m: number };
    if (!c.url || distanceM(z.center, input.zone) > z.radius_m) continue;
    try {
      const q = await agent.deals.requestQuote(c.author, c.url, { from: from.geo as Json, to: input.zone as unknown as Json, service: input.service ?? 'standard', parcel: st.parcel! });
      quotes.push({ c, q, price: (await open<{ price: Money }>((q.terms as Body).price, agent.keys)).price });
    } catch (e) { refused.push((e as Error).message); log(`carrier ${c.author.slice(0, 20)}… refused: ${(e as Error).message}`); }
  }
  if (!quotes.length) throw new Error(`no delivery from "${from.name}" to the buyer's zone for this parcel (${parcel.weight_g / 1000} kg${parcel.storage !== 'ambient' ? ', ' + parcel.storage : ''}${parcel.fragile ? ', fragile' : ''})${refused.length ? `: the carriers refused — ${refused.join('; ')}` : carriers.length ? '' : ': no carriers found nearby'}`);
  quotes.sort((a, b) => a.price.amount - b.price.amount);
  const { c, q: cq, price: delivery } = quotes[0]!;
  const ct = cq.terms as Body;
  const goodsMax = goods.goods_max_total;
  if (goodsMax.currency !== delivery.currency) throw new Error('the shop and the delivery use different currencies');
  // arbiter: those common to all parties → whose fee is within everyone's absolute cap → drawn by lot.
  // We tell the arbiter the deal amount (it is sealed in the arbiter's quote to us and to the arbiter).
  const mine = input.arbiters.trusted.map(a => a.did);
  const myCap = input.arbiters.fee_cap ?? DEFAULT_FEE_CAP;
  const total = goodsMax.amount + delivery.amount;
  const pool = commonArbiters((st.arbiters ?? []) as Did[], (ct.arbiters ?? []) as Did[], mine);
  const arbiterQuotes: Quote[] = [];
  for (const d of pool) {
    const a = input.arbiters.trusted.find(x => x.did === d)!;
    arbiterQuotes.push(await agent.deals.requestArbiterQuote(a.did, a.url, PROFILE, { amount: total, currency: goodsMax.currency }));
  }
  const fee = (q: Quote) => arbiterQuoteFee(q, total);   // we know the amount, so we check the fee against the bracket
  const caps = [st.arbiter_fee_cap ?? DEFAULT_FEE_CAP, ct.arbiter_fee_cap ?? DEFAULT_FEE_CAP, myCap] as unknown as ArbiterFeeCap[];
  const eligible = arbiterQuotes.filter(q => caps.every(cp => fee(q) <= cp.max)).map(q => q.issuer);
  const pick = pickArbiter(eligible, `${sq.id}|${cq.id}`);
  let arbiter: PurchaseQuote['arbiter'] = null;
  if (pick) {
    const a = input.arbiters.trusted.find(x => x.did === pick)!;
    arbiter = { did: a.did, url: a.url, quote: arbiterQuotes.find(q => q.issuer === pick)! };
    log(`arbiter by lot: ${pool.length} in common, ${eligible.length} with a suitable fee; fee ${fee(arbiter.quote) / 100} ${goodsMax.currency}`);
  } else if (input.arbiters.require || st.require_arbiter || ct.require_arbiter) {
    throw new Error(pool.length ? 'the common arbiters charge above the cap, and the deal is impossible without an arbiter' : 'there is no common arbiter, and the deal is impossible without an arbiter');
  }
  const arbiterFee = arbiter ? (arbiter.quote.terms as Body).fee as unknown as Money : null;
  if (arbiterFee && arbiterFee.currency !== goodsMax.currency) throw new Error('the arbiter uses a different currency');
  // cargo insurance: the insurer is named by the shop; possible only with an arbiter, since the indemnity is paid by its ruling
  const choice = st.insurance as unknown as { insurer: Did; url: string; premium_cap: ArbiterFeeCap } | undefined;
  let insurance: PurchaseQuote['insurance'] = null;
  if (choice && arbiter) {
    const iq = await agent.deals.requestQuote(choice.insurer, choice.url, { profile: PROFILE, coverage: goodsMax as unknown as Json, insured: hit.author });
    const part = await open<{ coverage: Money; premium: Money }>((iq.terms as Body).sealed, agent.keys);
    if (!withinCap(part.premium.amount, goodsMax.amount, choice.premium_cap)) throw new Error("the insurer's premium is above the shop's cap");
    insurance = { did: choice.insurer, url: choice.url, quote: iq, ...part };
    log(`cargo insured by the shop: coverage ${goodsMax.amount / 100} ${goodsMax.currency}`);
  }
  return {
    seller: { did: hit.author, url: hit.url, quote: sq, goods },
    carrier: { did: c.author, url: c.url!, quote: cq, price: delivery }, fulfillment: 'delivery',
    arbiter, arbiterPool: mine, arbiterQuotes, arbiterFeeCap: myCap, insurance,
    summary: { title: String(lb.title), sku: variant.sku, quantity: input.quantity, fulfillment: 'delivery', ship_from: String(from.name), goods_max: goodsMax, delivery,
      total_max: { amount: total, currency: goodsMax.currency }, eta_hours: ct.eta_hours as number, reserved_until: String(st.reserved_until),
      arbiter: arbiter?.did ?? null, arbiter_fee: arbiterFee, insured: insurance ? { insurer: insurance.did, coverage: goodsMax } : null },
  };
}

/**
 * Pickup: the shop's quote for collection at the location nearest to the buyer (a shop or a pickup point), without delivery.
 * The arbiter is common to the shop and the buyer, drawn by lot from the shop's quote id; there is no cargo insurance because nothing is carried.
 */
async function quotePickup(agent: Agent, input: Parameters<typeof quotePurchase>[1]): Promise<PurchaseQuote> {
  const log = input.log ?? (() => {});
  const { hit } = input;
  if (!hit.url) throw new Error("the shop's address is unknown");
  const lb = hit.record.body as Body;
  const variant = (lb.variants as unknown as { sku: string }[])[input.variant];
  if (!variant) throw new Error('no such variant');
  const sq = await agent.deals.requestQuote(hit.author, hit.url, { items: [{ product_code: lb.product_code as string, sku: variant.sku, quantity: input.quantity }], fulfillment: 'pickup', near: input.zone as unknown as Json, ...(input.documents ? { documents: input.documents as unknown as Json } : {}) });
  const st = sq.terms as Body;
  if (st.fulfillment !== 'pickup' || !st.pickup_at) throw new Error('the shop did not offer pickup');
  const goods = await open<GoodsPart>(st.goods, agent.keys);
  checkGoods(goods, lb, input.variant, input.quantity);
  const at = st.pickup_at as Body;
  const dist = Math.round(distanceM(at.geo as unknown as Geo, input.zone));
  if (dist > (input.pickupRadiusM ?? 15_000)) throw new Error(`pickup location "${at.name}" is too far: ${(dist / 1000).toFixed(1)} km`);
  const goodsMax = goods.goods_max_total;
  const mine = input.arbiters.trusted.map(a => a.did);
  const myCap = input.arbiters.fee_cap ?? DEFAULT_FEE_CAP;
  const pool = commonArbiters((st.arbiters ?? []) as Did[], mine);
  const arbiterQuotes: Quote[] = [];
  for (const d of pool) {
    const a = input.arbiters.trusted.find(x => x.did === d)!;
    arbiterQuotes.push(await agent.deals.requestArbiterQuote(a.did, a.url, PROFILE, goodsMax));
  }
  const fee = (q: Quote) => arbiterQuoteFee(q, goodsMax.amount);   // we know the amount, so we check the fee against the bracket
  const caps = [st.arbiter_fee_cap ?? DEFAULT_FEE_CAP, myCap] as unknown as ArbiterFeeCap[];
  const eligible = arbiterQuotes.filter(q => caps.every(cp => fee(q) <= cp.max)).map(q => q.issuer);
  const pick = pickArbiter(eligible, `${sq.id}|pickup`);
  let arbiter: PurchaseQuote['arbiter'] = null;
  if (pick) {
    const a = input.arbiters.trusted.find(x => x.did === pick)!;
    arbiter = { did: a.did, url: a.url, quote: arbiterQuotes.find(q => q.issuer === pick)! };
    log(`arbiter by lot: in common ${pool.length}, with a suitable fee ${eligible.length}`);
  } else if (input.arbiters.require || st.require_arbiter) throw new Error('there is no suitable common arbiter, and the deal is impossible without an arbiter');
  const arbiterFee = arbiter ? (arbiter.quote.terms as Body).fee as unknown as Money : null;
  if (arbiterFee && arbiterFee.currency !== goodsMax.currency) throw new Error('the arbiter uses a different currency');
  log(`pickup: "${at.name}"${at.address ? `, ${at.address}` : ''}, ${(dist / 1000).toFixed(1)} km`);
  return {
    seller: { did: hit.author, url: hit.url, quote: sq, goods }, carrier: null, fulfillment: 'pickup',
    arbiter, arbiterPool: mine, arbiterQuotes, arbiterFeeCap: myCap, insurance: null,
    summary: { title: String(lb.title), sku: variant.sku, quantity: input.quantity, fulfillment: 'pickup', ship_from: String(at.name), goods_max: goodsMax, delivery: { amount: 0, currency: goodsMax.currency },
      total_max: goodsMax, eta_hours: 0, reserved_until: String(st.reserved_until), arbiter: arbiter?.did ?? null, arbiter_fee: arbiterFee, insured: null, pickup_at: at, pickup_distance_m: dist },
  };
}

/** The Accord Network for payment: network did (genesis.ledger), node and network name. */
export interface ChainRef { did: Did; url: string; chain: string }
/** Buy for a principal under their power of attorney and from their allowance (ADR 0096, 0097). */
export interface OnBehalf { principal: Did; allowance: string }
/** Whose address the money comes back to. */
const backTo = (agent: Agent, b?: OnBehalf) => { if (!b) return agent.payTo(); const to = agent.principalPayTo(b.principal); if (!to) throw new Error('the principal\'s address is not known: a power of attorney kit is needed'); return to; };

/**
 * Agreement and locking the payment. Each part is sealed to those who need it; the payment plan contains no amounts.
 * Two lines are locked: to the shop (up to the cost of the goods) and to the carrier (the delivery price).
 */
export async function executePurchase(agent: Agent, pq: PurchaseQuote, input: { address: Body; zone: Geo; chain: ChainRef; policy?: PlanPolicy; fund?: boolean; onBehalf?: OnBehalf; log?: (s: string) => void }) {
  const log = input.log ?? (() => {});
  await agent.connectChain({ url: input.chain.url, chain: input.chain.chain });
  if (!pq.carrier) return executePickup(agent, pq, input);
  const st = pq.seller.quote.terms as Body, ct = pq.carrier.quote.terms as Body;
  const sc = st as unknown as ChainQuote, cc = ct as unknown as ChainQuote;
  const ac = pq.arbiter ? pq.arbiter.quote.terms as unknown as ChainQuote : null, ic = pq.insurance ? pq.insurance.quote.terms as unknown as ChainQuote : null;
  const ref = `offer:${pq.seller.quote.id}`;
  const me = agent.dealKey(ref);
  const currency = pq.summary.goods_max.currency;
  const parties = (...ds: (Did | undefined)[]) => [...new Set(ds.filter((d): d is Did => !!d))];
  const terms: Body = {
    seller_quote: pq.seller.quote.id, carrier_quote: pq.carrier.quote.id,
    goods: await seal(pq.seller.goods as unknown as Json, parties(agent.did, pq.seller.did)) as unknown as Json,
    delivery: { from: st.ship_from!, to_zone: input.zone as unknown as Json, eta_hours: ct.eta_hours!, service: ct.service!,
      price: await seal({ price: pq.carrier.price } as unknown as Json, parties(agent.did, pq.carrier.did)) as unknown as Json },
    total_max: await seal(pq.summary.total_max as unknown as Json, [agent.did]) as unknown as Json,
    address: (await seal(input.address, [pq.carrier.did])) as unknown as Json,
    arbiter_pool: pq.arbiterPool as unknown as Json,
    arbiter_quotes: pq.arbiterQuotes as unknown as Json,
    arbiter_fee_cap: pq.arbiterFeeCap as unknown as Json,
    ...(pq.arbiter ? { arbiter_url: pq.arbiter.url } : {}),
    payment: {
      mode: 'chain-escrow', chain: input.chain.did, chain_url: input.chain.url, currency,
      plan: commercePlan({ arbiter: !!pq.arbiter, insurance: !!pq.insurance, ...(input.policy ? { policy: input.policy } : {}) }) as unknown as Json,
      keys: { buyer: me, seller: sc.deal_key, carrier: cc.deal_key, ...(ac ? { arbiter: ac.deal_key } : {}), ...(ic ? { insurer: ic.deal_key } : {}) },
      pay_to: { buyer: backTo(agent, input.onBehalf), seller: sc.pay_to, carrier: cc.pay_to, ...(ac ? { arbiter: ac.pay_to } : {}), ...(ic ? { insurer: ic.pay_to } : {}) } as unknown as Json,
    },
  };
  const roles: Record<string, Did> = { buyer: agent.did, seller: pq.seller.did, carrier: pq.carrier.did, ...(pq.arbiter ? { arbiter: pq.arbiter.did } : {}), ...(pq.insurance ? { insurer: pq.insurance.did } : {}) };
  const r = await agent.deals.propose({ profile: PROFILE, roles, terms, ...(input.onBehalf ? { principals: agent.actingFor(input.onBehalf.principal, PROFILE, 'buyer') } : {}), quotes: [pq.seller.quote, pq.carrier.quote, ...(pq.arbiter ? [pq.arbiter.quote] : []), ...(pq.insurance ? [pq.insurance.quote] : [])],
    urls: { [pq.seller.did]: pq.seller.url, [pq.carrier.did]: pq.carrier.url, ...(pq.arbiter ? { [pq.arbiter.did]: pq.arbiter.url } : {}), ...(pq.insurance ? { [pq.insurance.did]: pq.insurance.url } : {}) } });
  if (!r.ok) return { ok: false as const, refusals: r.refusals };
  agent.party!.bind(ref, r.id);
  log(`agreement concluded: ${r.id}`);
  if (input.fund === false) return { ok: true as const, agreementId: r.id };
  const f = await fundPurchase(agent, r.id, input.onBehalf);
  if (!f.ok) throw new Error(`the payment was not locked: ${f.error}`);
  log(`payment locked: ${pq.summary.total_max.amount / 100} ${currency}`);
  return { ok: true as const, agreementId: r.id, escrow: { height: f.height } };
}

/** Pickup: an agreement between the buyer and the shop (and the arbiter) without an address or delivery; the payment is a single line to the shop. */
async function executePickup(agent: Agent, pq: PurchaseQuote, input: { chain: ChainRef; policy?: PlanPolicy; fund?: boolean; onBehalf?: OnBehalf; log?: (s: string) => void }) {
  const log = input.log ?? (() => {});
  const st = pq.seller.quote.terms as Body, sc = st as unknown as ChainQuote;
  const ac = pq.arbiter ? pq.arbiter.quote.terms as unknown as ChainQuote : null;
  const ref = `offer:${pq.seller.quote.id}`;
  const me = agent.dealKey(ref);
  const terms: Body = {
    seller_quote: pq.seller.quote.id, fulfillment: 'pickup',
    goods: await seal(pq.seller.goods as unknown as Json, [agent.did, pq.seller.did]) as unknown as Json,
    pickup: { at: st.pickup_at! },
    total_max: await seal(pq.summary.total_max as unknown as Json, [agent.did]) as unknown as Json,
    arbiter_pool: pq.arbiterPool as unknown as Json, arbiter_quotes: pq.arbiterQuotes as unknown as Json, arbiter_fee_cap: pq.arbiterFeeCap as unknown as Json,
    ...(pq.arbiter ? { arbiter_url: pq.arbiter.url } : {}),
    payment: {
      mode: 'chain-escrow', chain: input.chain.did, chain_url: input.chain.url, currency: pq.summary.goods_max.currency,
      plan: commercePlan({ arbiter: !!pq.arbiter, insurance: false, pickup: true, ...(input.policy ? { policy: input.policy } : {}) }) as unknown as Json,
      keys: { buyer: me, seller: sc.deal_key, ...(ac ? { arbiter: ac.deal_key } : {}) },
      pay_to: { buyer: backTo(agent, input.onBehalf), seller: sc.pay_to, ...(ac ? { arbiter: ac.pay_to } : {}) } as unknown as Json,
    },
  };
  const roles: Record<string, Did> = { buyer: agent.did, seller: pq.seller.did, ...(pq.arbiter ? { arbiter: pq.arbiter.did } : {}) };
  const r = await agent.deals.propose({ profile: PROFILE, roles, terms, ...(input.onBehalf ? { principals: agent.actingFor(input.onBehalf.principal, PROFILE, 'buyer') } : {}), quotes: [pq.seller.quote, ...(pq.arbiter ? [pq.arbiter.quote] : [])],
    urls: { [pq.seller.did]: pq.seller.url, ...(pq.arbiter ? { [pq.arbiter.did]: pq.arbiter.url } : {}) } });
  if (!r.ok) return { ok: false as const, refusals: r.refusals };
  agent.party!.bind(ref, r.id);
  log(`pickup agreement concluded: ${r.id}`);
  if (input.fund === false) return { ok: true as const, agreementId: r.id };
  const f = await fundPurchase(agent, r.id, input.onBehalf);
  if (!f.ok) throw new Error(`the payment was not locked: ${f.error}`);
  log(`payment locked: ${pq.summary.total_max.amount / 100} ${pq.summary.total_max.currency}; collect at "${pq.summary.ship_from}"`);
  return { ok: true as const, agreementId: r.id, escrow: { height: f.height } };
}

/** Lock the payment under our agreement: lines to the shop and the carrier (amounts come from the parts sealed to us); for pickup, only to the shop. */
export async function fundPurchase(agent: Agent, id: HashId, onBehalf?: OnBehalf) {
  const lock = (lines: { cap: number; to: ShieldedAddress }[]) => onBehalf ? agent.payFromAllowance(onBehalf.allowance, id, lines.map((l, payout) => ({ ...l, payout }))) : agent.deals.fund(id, lines);
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('no such agreement');
  const t = a.offer.terms as Body;
  const goods = await open<GoodsPart>(t.goods, agent.keys);
  if (t.fulfillment === 'pickup') return lock([{ cap: goods.goods_max_total.amount, to: ((t.payment as Body).pay_to as unknown as Record<string, ShieldedAddress>).seller! }]);
  const price = (await open<{ price: Money }>((t.delivery as Body).price, agent.keys)).price;
  const pay = (t.payment as Body).pay_to as unknown as Record<string, ShieldedAddress>;
  return lock([{ cap: goods.goods_max_total.amount, to: pay.seller! }, { cap: price.amount, to: pay.carrier! }]);
}

/** The arbiter fee under our agreement and the buyer's dispute deposit: a line to the arbiter (the loser pays). */
export async function disputeDeposit(agent: Agent, id: HashId) {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('no such agreement');
  const arb = a.offer.roles.arbiter;
  const q = arb ? a.offer.quotes.find(x => x.issuer === arb) : undefined;
  if (!q) throw new Error('the deal has no arbiter');
  const fee = ((q.terms as Body).fee as unknown as Money).amount;
  const pay = ((a.offer.terms as Body).payment as Body).pay_to as unknown as Record<string, ShieldedAddress>;
  return agent.deals.deposit(id, [{ payout: arbiterPayout((a.offer.terms as Body).fulfillment === 'pickup' ? 'pickup' : 'delivery'), cap: fee, to: pay.arbiter! }]);
}

export interface BuyInput {
  query: QueryTemplate;
  quantity: number;
  zone: Geo;
  address: Body;
  chain: ChainRef;
  arbiters: ArbiterChoice;
  policy?: PlanPolicy;
  fund?: boolean;
  carrierRadiusM?: number;
  service?: 'standard' | 'express';
  /** Pickup instead of delivery: a shop location no farther than pickupRadiusM (15 km by default) from the zone. */
  fulfillment?: Fulfillment;
  pickupRadiusM?: number;
  /** Documents for items sold against a document (a prescription, etc.): only the required fields. */
  documents?: DocumentPresentation[];
  /** The most the purchase may cost with delivery (in the smallest units of the shop's currency): nobody looks at the price before the payment here. */
  max_total?: number;
  log?: (s: string) => void;
}

export interface BuyResult { ok: boolean; agreementId?: string; summary: Body; refusals?: { party: Did; reason: string }[]; escrow?: { height: number } }

/** All at once: search at all indexers; by price, the first variant that can be delivered; agreement and payment. */
export async function buy(agent: Agent, input: BuyInput): Promise<BuyResult> {
  const log = input.log ?? (() => {});
  const { hits } = await agent.searchEverywhere({ ...input.query, group: 'variant' });
  const options = hits.filter(h => h.url && h.variants.length === 1);
  if (!options.length) throw new Error('nothing found');
  options.sort((a, b) => variantPrice(a, a.variants[0]!) - variantPrice(b, b.variants[0]!));
  log(`variants found: ${options.length}`);
  let pq: PurchaseQuote | null = null;
  const reasons: string[] = [];
  for (const hit of options) {
    const title = (hit.record.body as Body).title;
    try { const x = await quotePurchase(agent, { hit, variant: hit.variants[0]!, quantity: input.quantity, zone: input.zone, schema: input.query.schema, arbiters: input.arbiters,
      ...(input.service ? { service: input.service } : {}), ...(input.carrierRadiusM ? { carrierRadiusM: input.carrierRadiusM } : {}),
      ...(input.fulfillment ? { fulfillment: input.fulfillment } : {}), ...(input.pickupRadiusM ? { pickupRadiusM: input.pickupRadiusM } : {}),
      ...(input.documents ? { documents: input.documents } : {}), log });
      if (input.max_total !== undefined && x.summary.total_max.amount > input.max_total) throw new Error(`costs up to ${x.summary.total_max.amount} ${x.summary.total_max.currency}, the limit is ${input.max_total}`);
      pq = x; break; }
    catch (e) { reasons.push(`${title}: ${(e as Error).message}`); log(`${title} at ${hit.author.slice(0, 20)}…: ${(e as Error).message} — trying the next one`); }
  }
  if (!pq) throw new Error(`${input.fulfillment === 'pickup' ? 'no variant with pickup near you' : 'no variant with delivery to your zone'} (${reasons.join('; ')})`);
  const s = pq.summary;
  log(s.fulfillment === 'pickup' ? `selected: ${s.title} (${s.sku}); goods up to ${s.goods_max.amount / 100}, pickup at "${s.ship_from}", reserved until ${s.reserved_until}`
    : `selected: ${s.title} (${s.sku}); goods up to ${s.goods_max.amount / 100} from "${s.ship_from}", reserved until ${s.reserved_until}; delivery ${s.delivery.amount / 100}, about ${s.eta_hours} h`);
  const summary: Body = { item: s.title, sku: s.sku, quantity: s.quantity, fulfillment: s.fulfillment, goods_max_total: s.goods_max as unknown as Json, delivery: s.delivery as unknown as Json, total_max: s.total_max as unknown as Json, eta_hours: s.eta_hours, arbiter: s.arbiter, arbiter_fee: s.arbiter_fee as unknown as Json, insured: s.insured as unknown as Json,
    ...(s.pickup_at ? { pickup_at: s.pickup_at as unknown as Json, pickup_distance_m: s.pickup_distance_m! } : {}) };
  const r = await executePurchase(agent, pq, { address: input.address, zone: input.zone, chain: input.chain, ...(input.policy ? { policy: input.policy } : {}), ...(input.fund === false ? { fund: false } : {}), log });
  if (!r.ok) return { ok: false, summary, refusals: r.refusals };
  return { ok: true, agreementId: r.agreementId, summary, ...(r.escrow ? { escrow: r.escrow } : {}) };
}

if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { readFileSync } = await import('node:fs');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, query: { type: 'string' }, quantity: { type: 'string' }, order: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' }, arbiter: { type: 'string' }, max: { type: 'string' } } });
  if (!o.chain?.includes('=') || !o['chain-id'] || !o.arbiter?.includes('=')) { console.error('required: --chain <network did>=<node url> --chain-id <network name> and --arbiter <did>=<url>'); process.exit(2); }
  const arb = { did: o.arbiter.slice(0, o.arbiter.indexOf('=')) as Did, url: o.arbiter.slice(o.arbiter.indexOf('=') + 1) };
  const chain = { did: o.chain.slice(0, o.chain.indexOf('=')) as Did, url: o.chain.slice(o.chain.indexOf('=') + 1), chain: o['chain-id'] };
  const order = JSON.parse(readFileSync(o.order ?? new URL('./order.json', import.meta.url).pathname, 'utf8')) as { zone: Geo; address: Body };
  const agent = await Agent.open(o.data ?? 'data/me');
  const query = JSON.parse(readFileSync(o.query ?? new URL('../queries/paint-large.json', import.meta.url).pathname, 'utf8')) as QueryTemplate;
  const r = await buy(agent, { query, quantity: Number(o.quantity ?? 1), zone: order.zone, address: order.address, chain, arbiters: { trusted: [arb] }, ...(o.max ? { max_total: Number(o.max) } : {}), log: console.log });
  agent.disconnectChain();
  console.log(r.ok ? `agreement concluded: ${r.agreementId}` : `no agreement: ${JSON.stringify(r.refusals)}`);
  console.log(JSON.stringify(r.summary, null, 2));
}
