// Example: the shop's behavior in deals (quotes, reserve, acceptance, payment through the network). Profile commerce/v1.
// The shop seals the contents and prices for the buyer; it does not see the buyer's address, nor the delivery payment.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, actsByKey, canonicalString, distanceM, verifyDocumentPresentation, offerId, principalsOf, type Json, type Quote, type Offer, type HashId, type TrustView, type Document, type DocumentPresentation, type PresentedDocument, type ProximityLink, readJson, writeJson } from 'accord-core';
import { TAX_PARTS, returnFits, factBy, seatOf, taxTerms, taxTermsCm, type DealEvent } from '../../../accord-chain/src/index.ts';
import { refundOf, swapped, type Refund, type ReturnItem, type SwapItem } from './refund.ts';
import { Node, payBy, startServer, type DealBehavior } from '../../src/index.ts';
import { RETURN_PROFILE, RETURN_COURIER_PROFILE, EXCHANGE_PROFILE, PAYOUT_RETURN, checkCourierReturn, exchangePlan, type CourierReturnRules, returnPlan, type ReturnPolicy, PROFILE, PAYOUT, arbiterPayout, fulfillmentOf, type Fulfillment, money, same, checkArbiter, checkInsurance, checkPayment, parcelOf, checkParcel, openPart, sealFor, type Package, DEFAULT_POLICY, DEFAULT_FEE_CAP, type Body, type Money, type PlanPolicy, type InsuranceChoice, type GoodsPart, type InsurancePart, type ChainPayment } from '../commerce.ts';
import type { Did, ArbiterFeeCap } from 'accord-core';

export interface ShopOptions {
  /** Trusted Accord networks (network did from the genesis). */
  chains: Did[];
  /** Arbiters the shop accepts (stated in the quote). */
  arbiters: Did[];
  /** Do not sell without an arbiter. Off by default: a deal without an arbiter is possible if there is no common one. */
  require_arbiter?: boolean;
  /** How much the shop is ready to pay the arbiter if it loses a dispute. By default — 5% and no more than 1000 ₽. */
  arbiter_fee_cap?: ArbiterFeeCap;
  /** Cargo insurance: the insurer and the premium cap. Applies only if the deal has an arbiter. */
  insurance?: InsuranceChoice | null;
  policy?: PlanPolicy;
  /** How the shop hands out orders: delivery, pickup from its locations (shop, pickup point) or both. By default — delivery only. */
  fulfillment?: Fulfillment[];
  /**
   * "By document" items (ADR 0014): the trust view for the signers' passports and the shop's rule on whose signatures
   * it accepts (for example, a pharmacy — a doctor entitled to prescribe and a clinic). Returns the refusal reason or null.
   */
  documents?: { view: TrustView; accept(d: Extract<PresentedDocument, { ok: true }>): string | null };
  /** The kind of tax on a product (ADR 0135), by its listing: with it the shop's payout is taxed. At most four kinds in one order. */
  tax?: (listing: Listing) => string;
  /** Purchase return (commerce/return/v1): the rules are open in the quote. Absent — the shop does not accept returns. */
  returns?: ReturnPolicy;
  /** Sell to representatives by power of attorney (ADR 0096): whose passports we trust. */
  trust?: () => TrustView;
  log?: (s: string) => void;
}

const QUOTE_TTL_MS = 10 * 60_000;

interface Variant { sku: string; price: Money; quantity?: number; stock?: { location: string; quantity: number }[]; package?: Package }
interface Listing { product_code: string; title: string; sale_unit: 'piece' | 'packed' | 'weight'; measure?: { unit: string; tolerance_pct?: number }; delivery_constraints?: { max_hours?: number };
  /** The item is available only for some of the ways (for example, pickup only); no field — same as the shop. */
  fulfillment?: Fulfillment[];
  /**
   * Sold only by the holder's document: document type, fields that must match, and the field with the quantity per
   * use. The type and fields come from the issuer's schema (for example, a clinic's prescription); to the shop they are just strings.
   */
  requires_document?: DocumentRequirement;
  variants: Variant[] }
export interface DocumentRequirement { type: string; fields: Record<string, Json>; quantity_field?: string }
interface Location { code: string; name: string; kind?: 'store' | 'warehouse' | 'pickup'; address?: string; hours?: string; geo: { lat_e6: number; lon_e6: number } }
/** Where orders can be picked up: a shop and a pickup point, not a warehouse. */
const servesPickup = (l: Location) => l.kind === 'store' || l.kind === 'pickup';

/** The shop's active items and locations — from its own journal (the latest record by key). */
async function catalog(node: Node) {
  const listings = new Map<string, Listing>(), locations = new Map<string, Location>(), counted = new Map<string, number>();
  for (const r of await node.log.list()) {
    if (r.type === 'commerce.listing') {
      const l = r.body as unknown as Listing;
      listings.set(l.product_code, l);
      for (const v of l.variants) counted.set(v.sku, Date.parse(r.created_at));
    }
    if (r.type === 'commerce.location') locations.set((r.body as unknown as Location).code, r.body as unknown as Location);
  }
  return { listings, locations, counted };
}

/** What is not for sale any more: quoted (until the quote expires) and ordered. items — sku@location → quantity. */
interface Reserve {
  holds: Record<string, { until: number; items: Record<string, number>; docs?: Document[] }>;
  /** gone — when the goods left the shop: a stock record published later no longer has them in it. */
  orders: Record<string, { items: Record<string, number>; gone?: number }>;
}

export function shopBehavior(node: Node, opts: ShopOptions): DealBehavior & { reserved(): Map<string, number> } {
  // the reserve survives a restart: a file of the node. A quote's key is the buyer and the request id (the id alone is chosen by the sender)
  const file = join(node.dir, 'reserve.json'), r = readJson<Reserve>(file, { holds: {}, orders: {} });
  const save = () => writeJson(file, r);
  const holdKey = (buyer: Did, request: string) => `${buyer} ${request}`;
  const reservedNow = (counted?: Map<string, number>) => {
    const m = new Map<string, number>();
    const add = (items: Record<string, number>, since?: number) => { for (const [k, n] of Object.entries(items)) if (since === undefined || !((counted?.get(k.slice(0, k.lastIndexOf('@'))) ?? 0) > since)) m.set(k, (m.get(k) ?? 0) + n); };
    for (const h of Object.values(r.holds)) if (h.until > Date.now()) add(h.items);
    for (const o of Object.values(r.orders)) add(o.items, o.gone);
    return m;
  };
  const left = (id: string) => { const o = r.orders[id]; if (o && !o.gone) { o.gone = Date.now(); save(); } };
  /** The order is off and the goods are still here: they are for sale again. false — nothing to give back (a repeat). */
  const release = (id: string) => { if (!r.orders[id] || r.orders[id]!.gone) return false; delete r.orders[id]; save(); return true; };

  return {
    reserved: () => reservedNow(),
    ...(opts.trust ? { powers: node.powerCheck(opts.trust) } : {}),

    async quote(req) {
      if ((req.body as Body | null)?.return_of !== undefined) {
        const { counted } = await catalog(node);
        return returnQuote(node, opts, req.from, req.id, req.body as Body, (sku, at) => reservedNow(counted).get(`${sku}@${at}`) ?? 0, items => {
          r.holds[holdKey(req.from, req.id)] = { until: Date.now() + QUOTE_TTL_MS, items }; save();
        });
      }
      const b = req.body as { items?: { product_code: string; sku: string; quantity: number }[]; ship_from?: string; fulfillment?: Fulfillment; near?: { lat_e6: number; lon_e6: number }; documents?: DocumentPresentation[] };
      if (!Array.isArray(b?.items) || !b.items.length) throw new AccordError('bad_request', 'items: [{ product_code, sku, quantity }], fulfillment?: delivery | pickup, near?: geo');
      const how: Fulfillment = b.fulfillment ?? 'delivery';
      if (how !== 'delivery' && how !== 'pickup') throw new AccordError('bad_request', 'fulfillment: delivery | pickup');
      const ways = opts.fulfillment ?? ['delivery'];
      if (!ways.includes(how)) throw new AccordError('not_offered', how === 'pickup' ? 'we have no pickup' : 'we have no delivery — pickup only');
      const pickup = how === 'pickup';
      const { listings, locations, counted } = await catalog(node);
      const busy = reservedNow(counted);
      const lines: Body[] = [];
      let currency: string | null = null, total = 0, max = 0;
      const want = new Map<string, { quantity: number; stock: Variant['stock'] }>();
      const parcelLines: Parameters<typeof parcelOf>[0] = [];
      const docs: Document[] = [], kinds = new Map<string, number>();
      for (const it of b.items) {
        const l = listings.get(it.product_code);
        const v = l?.variants.find(x => x.sku === it.sku);
        if (!l || !v) throw new AccordError('not_found', `no product ${it.product_code}/${it.sku}`);
        if (l.requires_document) docs.push(await checkDocument(node, opts, l.requires_document, it.quantity, b.documents ?? [], req.from, l.title));
        if (l.fulfillment && !l.fulfillment.includes(how)) throw new AccordError('not_offered', `"${l.title}" — only ${l.fulfillment.map(f => f === 'pickup' ? 'pickup' : 'delivery').join(' or ')}`);
        if (!Number.isSafeInteger(it.quantity) || it.quantity <= 0) throw new AccordError('bad_request', 'quantity: integer > 0');
        currency ??= v.price.currency;
        if (v.price.currency !== currency) throw new AccordError('bad_request', 'different currencies in one order');
        // by weight: quantity in measure units (g), price per 1000 units
        const line = l.sale_unit === 'weight' ? Math.ceil(v.price.amount * it.quantity / 1000) : v.price.amount * it.quantity;
        const tol = l.sale_unit === 'weight' ? (l.measure?.tolerance_pct ?? 0) : 0;
        const lineMax = Math.ceil(line * (100 + tol) / 100);
        total += line; max += lineMax;
        const kind = opts.tax?.(l);
        if (kind) kinds.set(kind, (kinds.get(kind) ?? 0) + lineMax);
        lines.push({ product_code: l.product_code, sku: v.sku, title: l.title, sale_unit: l.sale_unit, quantity: it.quantity,
          unit_price: v.price as unknown as Json, total: money(line, currency) as unknown as Json, max_total: money(lineMax, currency) as unknown as Json, ...(kind ? { tax: kind } : {}) });
        if (want.has(v.sku)) throw new AccordError('bad_request', `${v.sku} is listed twice: state one quantity`);
        want.set(v.sku, { quantity: it.quantity, stock: v.stock });
        // parcel: for goods by weight the package is per 1000 measure units (kg), with the tolerance. With pickup there is no parcel
        if (pickup) continue;
        if (!v.package) throw new AccordError('bad_request', `${v.sku} has no package specified — delivery cannot be calculated`);
        parcelLines.push({ pkg: v.package, units: l.sale_unit === 'weight' ? it.quantity * (100 + tol) / 100 / 1000 : it.quantity, ...(l.delivery_constraints?.max_hours ? { max_hours: l.delivery_constraints.max_hours } : {}) });
      }
      // ship-from location: the given one or the first that has enough of everything; for pickup — only shops and pickup points, nearest to the buyer first
      let candidates = b.ship_from ? [b.ship_from] : [...locations.keys()];
      if (pickup) {
        candidates = candidates.filter(c => locations.has(c) && servesPickup(locations.get(c)!));
        const near = b.near;
        if (near) candidates.sort((x, y) => distanceM(locations.get(x)!.geo, near) - distanceM(locations.get(y)!.geo, near));
      }
      const from = candidates.find(code => [...want].every(([sku, { quantity, stock }]) => (stock?.find(s => s.location === code)?.quantity ?? 0) - (busy.get(`${sku}@${code}`) ?? 0) >= quantity));
      if (!from || !locations.has(from)) throw new AccordError('out_of_stock', pickup ? 'no pickup location has the needed quantity' : 'no location has the needed quantity');
      const loc = locations.get(from)!;
      const ttl = QUOTE_TTL_MS;
      // contents and prices — only for the buyer (and us); open is what others need: location, parcel, rules
      const goods: GoodsPart = { items: lines, goods_total: money(total, currency!), goods_max_total: money(max, currency!) };
      if (kinds.size > TAX_PARTS) throw new AccordError('not_offered', `goods of more than ${TAX_PARTS} kinds of tax: please make two orders`);
      if (kinds.size && max > 0) goods.tax = taxTerms([...kinds].filter(([, share]) => share > 0).map(([kind, share]) => ({ kind, share })));
      const place: Body = { code: loc.code, name: loc.name, geo: loc.geo, ...(loc.address ? { address: loc.address } : {}), ...(loc.hours ? { hours: loc.hours } : {}) };
      const terms: Body = { goods: await sealFor(goods as unknown as Json, [req.from, node.did]), fulfillment: how, ...(goods.tax ? { tax: taxTermsCm(goods.tax) } : {}),
        ...(pickup ? { pickup_at: place } : { ship_from: { code: loc.code, name: loc.name, geo: loc.geo }, parcel: parcelOf(parcelLines) as unknown as Json }), reserved_until: new Date(Date.now() + ttl).toISOString(), hold: req.id, pay_by: payBy(),
        deal_key: node.dealKey(`quote:${req.id}`), pay_to: node.payTo() as unknown as Json,
        ...(opts.returns ? { returns: opts.returns as unknown as Json } : {}),
        arbiters: opts.arbiters as unknown as Json, require_arbiter: opts.require_arbiter ?? false, arbiter_fee_cap: (opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as Json,
        ...(!pickup && opts.insurance && max >= (opts.insurance.min_goods ?? 0) ? { insurance: opts.insurance as unknown as Json } : {}) };
      // while the contents were being sealed, another quote could have taken the same goods
      const now = reservedNow(counted);
      for (const [sku, { quantity, stock }] of want) if ((stock?.find(s => s.location === from)?.quantity ?? 0) - (now.get(`${sku}@${from}`) ?? 0) < quantity) throw new AccordError('out_of_stock', 'the last ones have just been taken');
      // the reserve is held until the quote expires; the request id also goes into the terms as hold
      for (const [k, h] of Object.entries(r.holds)) if (h.until <= Date.now()) delete r.holds[k];
      for (const [k, o] of Object.entries(r.orders)) if (o.gone && Object.keys(o.items).every(i => (counted.get(i.slice(0, i.lastIndexOf('@'))) ?? 0) > o.gone!)) delete r.orders[k];
      r.holds[holdKey(req.from, req.id)] = { until: Date.now() + ttl, items: Object.fromEntries([...want].map(([sku, w]) => [`${sku}@${from}`, w.quantity])), ...(docs.length ? { docs } : {}) };
      save();
      return { profile: PROFILE, terms, ttlMs: ttl };
    },

    async accept(offer: Offer, ctx: { roles: string[]; myQuotes: Quote[] }) {
      if (RETURNS.includes(offer.profile)) return acceptReturn(node, opts, offer, ctx.myQuotes);
      if (!ctx.roles.includes('seller')) throw new AccordError('forbidden', 'we must be the seller in this agreement');
      const t = offer.terms as Body;
      const q = ctx.myQuotes.find(x => x.id === t.seller_quote);
      if (!q) throw new AccordError('forbidden', 'our quote is not in the offer');
      const qt = q.terms as Body;
      const mine = await openPart<GoodsPart>(qt.goods, node.keys), theirs = await openPart<GoodsPart>(t.goods, node.keys);
      if (!mine || !theirs || !same(theirs.items, mine.items) || !same(theirs.goods_max_total, mine.goods_max_total)) throw new AccordError('forbidden', 'the terms do not match our quote');
      const how = fulfillmentOf(offer);
      if (how !== (qt.fulfillment ?? 'delivery')) throw new AccordError('forbidden', 'the way of receiving the order is not the one in our quote');
      if (how === 'pickup') {
        // pickup: the location comes from our quote; no delivery, no cargo insurer, no buyer's address
        if (!same((t.pickup as Body | undefined)?.at, qt.pickup_at)) throw new AccordError('forbidden', 'the pickup location is not the one in our quote');
        const extra = Object.keys(offer.roles).filter(r => !['buyer', 'seller'].includes(r));
        if (extra.length) throw new AccordError('forbidden', `extra roles in a pickup deal: ${extra.join(', ')}`);
      } else {
        if (!same((t.delivery as Body | undefined)?.from, qt.ship_from)) throw new AccordError('forbidden', 'the terms do not match our quote');
        if (!offer.roles.carrier) throw new AccordError('forbidden', 'a carrier is required');
        checkParcel(offer);
      }
      const seat = checkArbiter(offer, { arbiters: opts.arbiters, require_arbiter: opts.require_arbiter ?? false });
      const ins = await checkInsurance(offer, !!seat, node.keys, mine.goods_max_total);
      const p = checkPayment(offer, { role: 'seller', quote: q, chains: opts.chains, policy: opts.policy ?? DEFAULT_POLICY, arbiter: !!seat, insurance: !!offer.roles.insurer });
      if (p.currency !== mine.goods_max_total.currency) throw new AccordError('forbidden', 'wrong payment currency');
      void ins;
    },

    replay: true,
    async escrow(e: DealEvent) {
      const d0 = node.deals().deal(e.escrow as HashId);
      // closing of the purchase — the days for a return are counted from it
      if (d0?.agreement.offer.profile === EXCHANGE_PROFILE) {
        // given — the goods have left the shop, and in the purchase they stand in the place of the old ones; not brought or paid out — they are for sale again
        if (factBy(e, 'exchanged', 'seller')) left(e.escrow);
        if (e.kind === 'refundable' && node.hasFact(e.escrow, 'exchanged', 'seller')) { markSwapped(node, d0.agreement.offer); node.taxBack.forget(e.escrow); }
        if (e.kind === 'closed' && !node.hasFact(e.escrow, 'exchanged', 'seller')) release(e.escrow);
        return;
      }
      if (!d0 || d0.agreement.offer.profile !== PROFILE) return;
      if (e.kind === 'closed') {
        const refunded = !!(e.change.closure as { refunded?: boolean } | null)?.refunded;
        markClosed(node, e.escrow as HashId, refunded);
        if (refunded) release(e.escrow); else left(e.escrow);
        return;
      }
      if (e.kind === 'unpaid') { if (release(e.escrow)) opts.log?.(`order ${e.escrow} was not paid in time — the goods are for sale again`); return; }
      if (factBy(e, 'handed_over', 'seller') || factBy(e, 'collected', 'seller')) { left(e.escrow); return; }
      // the buyer cancelled the order before the handover: the network returns their money, the goods are in stock again; the order is not packed
      if (factBy(e, 'cancel', 'buyer')) {
        if (release(e.escrow)) opts.log?.(`order ${e.escrow} cancelled by the buyer — not packing it`);
        return;
      }
      // a line opening arrived: the shop checks that the amount locked for it is the one in the quote,
      // and only then makes the deposits (arbiter's fee, insurance premium) — by itself, without requests
      if (e.kind !== 'line' || !e.line?.opening || !node.paysUs(e.line.opening.recipient.owner)) return;
      const d = d0, t = d.agreement.offer.terms as Body, p = t.payment as unknown as ChainPayment;
      const goods = await openPart<GoodsPart>(t.goods, node.keys);
      const pickup = fulfillmentOf(d.agreement.offer) === 'pickup';
      if (e.line.payout === PAYOUT.seller) {
        if (!goods || e.line.opening.cap !== goods.goods_max_total.amount) { opts.log?.(`the payment line for ${e.escrow} is wrong — not handing the order over`); return; }
        opts.log?.(`the payment for ${e.escrow} is locked for us (${goods.goods_max_total.amount} ${p.currency}) — ready to pack${pickup ? ' for pickup' : ''}`);
        await depositSeller(node, e.escrow as HashId, opts.log);
      }
      if (!pickup && e.line.payout === PAYOUT.indemnity) opts.log?.(`the insurer deposited the cover for ${e.escrow}: ${e.line.opening.cap}`);
    },

    async concluded(a) {
      if (RETURNS.includes(a.offer.profile)) {
        const q = a.offer.quotes.find(x => x.issuer === node.did)!, k = holdKey(q.to, (q.terms as Body).hold as string), hold = r.holds[k];
        if (a.offer.profile === EXCHANGE_PROFILE) {
          if (!hold || hold.until < Date.now()) { opts.log?.(`exchange ${offerId(a.offer)}: the goods are no longer reserved`); return; }
          r.orders[offerId(a.offer)] ??= { items: hold.items }; delete r.holds[k]; save();
        }
        const ok = await lockReturn(node, a, opts.log);
        if (!ok && a.offer.profile === EXCHANGE_PROFILE) release(offerId(a.offer));
        return;
      }
      const t = a.offer.terms as Body;
      const id = offerId(a.offer);
      const from = (fulfillmentOf(a.offer) === 'pickup' ? (t.pickup as Body).at as Body : (t.delivery as Body).from as Body).code as string;
      const goods = await openPart<GoodsPart>(t.goods, node.keys);
      r.orders[id] ??= { items: Object.fromEntries(((goods?.items ?? []) as unknown as { sku: string; quantity: number }[]).map(it => [`${it.sku}@${from}`, it.quantity])) };
      for (const q of a.offer.quotes) if (q.issuer === node.did) {
        const k = holdKey(q.to, (q.terms as Body).hold as string), docs = r.holds[k]?.docs;
        if (docs) saveDealDocuments(node, id, docs);
        delete r.holds[k];
      }
      save();
    },
  };
}

/** The shop's deposits: the arbiter's fee (a guarantee in case of a loss) and the insurance premium. Not needed without an arbiter. */
export async function depositSeller(node: Node, id: HashId, log?: (s: string) => void) {
  const d = node.deals().deal(id);
  if (!d) return;
  const offer = d.agreement.offer, p = (offer.terms as Body).payment as unknown as ChainPayment;
  const lines: { payout: number; cap: number; to: ChainPayment['pay_to'][string] }[] = [];
  const seat = seatOf(offer);
  if (seat) lines.push({ payout: arbiterPayout(fulfillmentOf(offer)), cap: seat.fee.amount, to: seat.pay_to });
  if (offer.roles.insurer && p.pay_to.insurer) {
    const iq = offer.quotes.find(q => q.issuer === offer.roles.insurer);
    const part = iq ? await openPart<InsurancePart>((iq.terms as Body).sealed, node.keys) : null;
    if (part) lines.push({ payout: PAYOUT.premium, cap: part.premium.amount, to: p.pay_to.insurer });
  }
  const missing = lines.filter(l => !node.hasLine(id, l.payout, 'seller'));   // a repeated event: do not deposit twice
  if (!missing.length) return;
  const r = await node.deposit(id, 'seller', p.currency, missing).catch(e => ({ ok: false, error: (e as Error).message }));
  log?.(r.ok ? `deposits made: ${missing.map(l => l.cap).join(' + ')}` : `failed to make the deposits: ${r.error}`);
}

// ---------- "by document" items (ADR 0014) ----------

/** Check that the buyer presented their own valid document for the item and that it can still be used. */
async function checkDocument(node: Node, opts: ShopOptions, need: DocumentRequirement, quantity: number, shown: DocumentPresentation[], holder: string, title: string): Promise<Document> {
  if (!opts.documents) throw new AccordError('not_offered', `"${title}" is sold by document, and we do not check documents`);
  const cands = shown.filter(p => p?.document?.type === need.type);
  if (!cands.length) throw new AccordError('document_required', `"${title}": document ${need.type} is required`);
  const why: string[] = [];
  for (const p of cands) {
    const v = verifyDocumentPresentation(p, holder as never, opts.documents.view);
    if (!v.ok) { why.push(v.errors.join('; ')); continue; }
    const bad = Object.entries(need.fields).find(([k, val]) => !same(v.fields[k], val));
    if (bad) { why.push(`field ${bad[0]} does not match`); continue; }
    if (need.quantity_field && !(typeof v.fields[need.quantity_field] === 'number' && (v.fields[need.quantity_field] as number) >= quantity)) { why.push(`the document allows less than ${quantity}`); continue; }
    const no = opts.documents.accept(v);
    if (no) { why.push(no); continue; }
    if (v.document.uses) {
      const st = await node.documentUseState(v.document);
      if (st.next === null) { why.push('the document is already fully used'); continue; }
      if (st.ready_at > Date.now()) { why.push(`next use — no earlier than ${new Date(st.ready_at).toISOString()}`); continue; }
    }
    return v.document;
  }
  throw new AccordError('forbidden', `"${title}": the document does not fit — ${why.join(' | ')}`);
}

const docsFile = (node: Node) => join(node.dir, 'deal-documents.json');
function saveDealDocuments(node: Node, id: HashId, docs: Document[]) {
  const all = existsSync(docsFile(node)) ? JSON.parse(readFileSync(docsFile(node), 'utf8')) as Record<string, Document[]> : {};
  all[id] = docs;
  writeJson(docsFile(node), all);
}
/** Documents by which an item was sold in this deal. */
export function dealDocuments(node: Node, id: HashId): Document[] {
  return existsSync(docsFile(node)) ? (JSON.parse(readFileSync(docsFile(node), 'utf8')) as Record<string, Document[]>)[id] ?? [] : [];
}

/**
 * Record the use of the deal's documents in the network — before handing over the goods. The network refuses a repeat (the same prescription in another pharmacy)
 * and a use before the interval. If the use could not be recorded, the goods are not handed over (the deal returns the money on timeout).
 */
export async function useDealDocuments(node: Node, id: HashId): Promise<{ ok: boolean; error: string | null }> {
  for (const d of dealDocuments(node, id)) {
    const r = await node.useDocument(d);
    if (!r.ok) return { ok: false, error: r.error };
  }
  return { ok: true, error: null };
}

/**
 * Pickup: hand out the order at the counter. The shop's terminal calls a meeting over the near channel (Bluetooth LE, NFC,
 * ADR 0026), the buyer's phone confirms; the confirmation goes into the fact `collected`, the network checks the buyer's signature
 * on this challenge. Without a meeting nothing is paid out on timeout.
 */
export async function handOut(node: Node, id: HashId, link: ProximityLink) {
  const cosign = await node.meet(id, link, { with: 'buyer', role: 'seller' }) as unknown as Json;   // the meeting comes before the document use
  const u = await useDealDocuments(node, id);
  if (!u.ok) return { id: '' as HashId, ok: false, error: `document use not recorded: ${u.error}`, height: 0 };
  return node.fact(id, 'collected', { cosign });
}

if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' }, accreditor: { type: 'string', multiple: true }, insurer: { type: 'string' }, pickup: { type: 'boolean' } } });
  if (!o.chain?.includes('=') || !o['chain-id'] || !o.accreditor?.length) { console.error('required: --chain <network did>=<node url> --chain-id <network name> and --accreditor <did>=<url> (trusted)'); process.exit(2); }
  const { TrustFeed } = await import('accord-core');
  const { followAccreditedArbiters } = await import('../commerce.ts');
  const __node = await Node.open(o.data ?? 'data/shop');
  const node = __node;
  const chainDid = o.chain.slice(0, o.chain.indexOf('=')) as Did;
  await node.connectChain({ url: o.chain.slice(o.chain.indexOf('=') + 1), chain: o['chain-id'] });
  // arbiters — everyone currently accredited by trusted accreditors (a subscription to their journals)
  const accreditors = Object.fromEntries(o.accreditor.map(a => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]));
  const feed = new TrustFeed(node.keys, accreditors as Record<Did, string>, { verifiers: true });
  await feed.start();
  node.arbiterUrl = d => feed.view.arbiterUrl(d);
  const arbiters: Did[] = [];
  followAccreditedArbiters(feed, arbiters);
  const s = startServer(node, Number(o.port ?? 7400), o.host ?? '127.0.0.1', { behavior: shopBehavior(node, { chains: [chainDid], arbiters, trust: () => feed.view, log: console.log,
    // --pickup: besides delivery — pickup from shops and pickup points
    ...(o.pickup ? { fulfillment: ['delivery', 'pickup'] as Fulfillment[] } : {}),
    // cargo insurance: --insurer <did>=<url>; premium no more than 3% and no more than 500 ₽
    ...(o.insurer?.includes('=') ? { insurance: { insurer: o.insurer.slice(0, o.insurer.indexOf('=')) as Did, url: o.insurer.slice(o.insurer.indexOf('=') + 1), premium_cap: { bp: 300, max: 50_000 } } } : {}) }) });
  console.log(`shop ${node.did} accepts quote requests and offers at http://${s.hostname}:${s.port}`);
}

// ---------- purchase return (commerce/return/v1), by courier (commerce/return-courier/v1), exchange (commerce/exchange/v1) ----------
const RETURNS = [RETURN_PROFILE, RETURN_COURIER_PROFILE, EXCHANGE_PROFILE];
interface ReturnQuoteTerms { return_of: HashId; refund: Json; at: Body; bring_ms: number; deal_key: Did;
  /** By courier: the terms, the parcel and the arbiters. */ courier?: CourierReturnRules; parcel?: Json; arbiters?: Did[]; arbiter_fee_cap?: Json;
  /** An exchange: how long the shop may take to give the other goods; hold — their reserve. */ give_ms?: number; hold?: string }
const closedFile = (node: Node) => join(node.dir, 'closed-deals.json');
/** Purchases that are over: when, and how much of the payment came to us (null — it closed while we were off, the amount is hidden). */
const closedDeals = (node: Node) => readJson<Record<string, { at: number; got: number | null }>>(closedFile(node), {});
function markClosed(node: Node, id: HashId, refunded: boolean) {
  const all = closedDeals(node);
  if (all[id]) return;
  const l = node.party?.deal(id)?.lines.find(x => x?.payout === PAYOUT.seller && x.opening);
  // a dispute or a settlement leaves us a part: it is in the amount the payout went by (zero — the whole line)
  const got = refunded ? 0 : !l ? null : BigInt(l.src_cm) === 0n ? l.opening!.cap : node.party!.amount(l.src_cm)?.value ?? null;
  all[id] = { at: Date.now(), got };
  writeJson(closedFile(node), all);
}
const returnedFile = (node: Node) => join(node.dir, 'returns.json');
/** Purchase → its return deals; written before the money is locked, so that nothing is returned twice. */
const returned = (node: Node) => readJson<Record<string, (Refund & { id: HashId; swapped?: true })[]>>(returnedFile(node), {});
/** Returns whose money is being locked right now. */
const locking = new Set<HashId>();
/** Returns of this purchase, done or under way. Not brought in time, or never got into the network (we were cut off before the lock) — do not count. */
const returnsOf = (node: Node, purchase: HashId) => (returned(node)[purchase] ?? []).filter(({ id, swapped }) => { if (swapped) return false; const c = node.closure(id) as { refunded?: boolean } | null; return c ? !c.refunded : locking.has(id) || !!node.party?.deal(id); });
/** What we give back for these goods, as things stand now. */
const refundNow = (node: Node, purchase: HashId, goods: GoodsPart, got: number, items: unknown): Refund => {
  const tax = node.party?.taxPaid(purchase, PAYOUT.seller);
  return refundOf(goods, got, returnsOf(node, purchase), items, tax ? { payout: PAYOUT.seller, tax } : null);
};
const plain = ({ swap: _, ...r }: Refund): Refund => r;
/** By courier: the price of the carriage in the agreement, sealed for us too — we pay it. */
const carriage = async (node: Node, offer: Offer) => (await openPart<{ price: Money }>(((offer.terms as Body).delivery as Body | undefined)?.price, node.keys))?.price ?? null;
const sameRefund = (a: Refund, b: Refund) => canonicalString(a) === canonicalString(b);
const goodsOf = async (node: Node, purchase: HashId): Promise<GoodsPart> => {
  const g = await openPart<GoodsPart>((node.deals().deal(purchase)?.agreement.offer.terms as Body | undefined)?.goods, node.keys);
  if (!g) throw new AccordError('internal', 'cannot open the purchase contents');
  return (returned(node)[purchase] ?? []).filter(r => r.swapped).reduce(swapped, g);
};
/** The exchange is over: from now on the purchase has the other goods, and they can be returned like any others. */
function markSwapped(node: Node, offer: Offer) {
  const all = returned(node), of = (offer.terms as Body).return_of as HashId, id = offerId(offer), r = all[of]?.find(x => x.id === id);
  if (r?.swap && !r.swapped) { r.swapped = true; writeJson(returnedFile(node), all); }
}
/** The goods to give instead: another variant of the same product at the same price and of the same kind of tax, in stock at a location for customers. */
async function swapFor(node: Node, opts: ShopOptions, purchase: HashId, goods: GoodsPart, asked: { sku: string; quantity: number; for: string }[], busy: (sku: string, at: string) => number) {
  const { listings, locations } = await catalog(node), t = node.deals().deal(purchase)!.agreement.offer.terms as Body, items: SwapItem[] = [];
  const lines = goods.items as unknown as { product_code: string; sku: string; title: string; unit_price: Money; tax?: string }[], want: { sku: string; n: number; stock: Variant['stock'] }[] = [];
  for (const a of asked) {
    const line = lines.find(l => l.sku === a.sku), l = line && listings.get(line.product_code), v = l?.variants.find(x => x.sku === a.for), known = lines.find(x => x.sku === a.for);
    if (!line || !l || !v || a.for === a.sku) throw new AccordError('not_found', `${String(a.for)}: not another variant of the same goods`);
    if (!same(v.price, line.unit_price) || opts.tax?.(l) !== line.tax || (known && !same(known.unit_price, line.unit_price))) throw new AccordError('not_offered', `${v.sku} has another price: return the goods and buy the other ones`);
    items.push({ sku: v.sku, quantity: a.quantity, title: l.title }); want.push({ sku: v.sku, n: a.quantity, stock: v.stock });
  }
  if (new Set(items.map(i => i.sku)).size !== items.length) throw new AccordError('bad_request', 'the same goods are asked for twice');
  const first = (t.pickup as Body | undefined)?.at as Body | undefined, places = [...locations.values()].filter(servesPickup).sort((a, b) => Number(b.code === first?.code) - Number(a.code === first?.code));
  const at = places.find(p => want.every(w => (w.stock?.find(s => s.location === p.code)?.quantity ?? 0) - busy(w.sku, p.code) >= w.n));
  if (!at) throw new AccordError('out_of_stock', 'no shop location has these goods');
  return { items, at, hold: Object.fromEntries(want.map(w => [`${w.sku}@${at.code}`, w.n])) };
}
const placeOf = (l: Location): Body => ({ code: l.code, name: l.name, geo: l.geo, ...(l.address ? { address: l.address } : {}) }) as unknown as Body;

/**
 * Return quote: only to the buyer of this purchase, to the principal they bought it for (ADR 0148) or to whoever holds the buyer's key in it (ADR 0150), by the rules from our quote, within the term after the deal closed,
 * everything except goods by weight; `items` — a part of the purchase (ADR 0137). Bring the goods to a shop location (not a warehouse).
 * `by: 'courier'` — a courier brings them; `for` in every item — an exchange for this variant (ADR 0159).
 */
async function returnQuote(node: Node, opts: ShopOptions, from: Did, reqId: string, body: Body, busy: (sku: string, at: string) => number, hold: (items: Record<string, number>) => void) {
  const { return_of: id, items, acting } = body as { return_of?: unknown; items?: unknown; acting?: unknown };
  const d = typeof id === 'string' ? node.deals().deal(id as HashId) : null;
  const key = ((d?.agreement.offer.terms as Body | undefined)?.payment as unknown as ChainPayment | undefined)?.keys.buyer;
  if (!d || d.agreement.offer.profile !== PROFILE || (d.agreement.offer.roles.buyer !== from && principalsOf(d.agreement).buyer !== from && !actsByKey(key, acting, { deal: d.id, did: from }))) throw new AccordError('not_found', 'we have no such purchase with you');
  const mine = d.agreement.offer.quotes.find(q => q.issuer === node.did);
  const rules = (mine?.terms as Body | undefined)?.returns as unknown as ReturnPolicy | undefined;
  if (!rules) throw new AccordError('not_offered', 'this purchase cannot be returned');
  const closed = closedDeals(node)[d.id];
  if (!closed || closed.got === 0) throw new AccordError('forbidden', 'the purchase is not completed yet — cancel the order or open a dispute');
  if (closed.got === null) throw new AccordError('not_offered', 'the amount we received for this purchase is not known here: ask the shop');
  if (Date.now() - closed.at > rules.days * 86_400_000) throw new AccordError('expired', `the return term — ${rules.days} days after the purchase — has passed`);
  const now = await goodsOf(node, d.id), refund = refundNow(node, d.id, now, closed.got, items), base = { return_of: d.id, bring_ms: rules.bring_ms, deal_key: node.dealKey(`return:${reqId}`) };
  if (Array.isArray(items) && items.some(i => i?.for !== undefined)) {
    if (!rules.exchange_ms) throw new AccordError('not_offered', 'we do not exchange goods: return them and buy the other ones');
    const swap = await swapFor(node, opts, d.id, now, items as { sku: string; quantity: number; for: string }[], busy);
    hold(swap.hold);
    const terms: ReturnQuoteTerms = { ...base, refund: await sealFor({ ...refund, swap: swap.items } as unknown as Json, [from, node.did]), at: placeOf(swap.at), give_ms: rules.exchange_ms, hold: reqId };
    return { profile: EXCHANGE_PROFILE, terms: terms as unknown as Json, ttlMs: QUOTE_TTL_MS };
  }
  const { locations } = await catalog(node);
  const t = d.agreement.offer.terms as Body;
  const at = fulfillmentOf(d.agreement.offer) === 'pickup' ? (t.pickup as Body).at as Body
    : (() => { const l = [...locations.values()].find(servesPickup); if (!l) throw new AccordError('not_offered', 'no location to bring the goods to'); return placeOf(l); })();
  const terms: ReturnQuoteTerms = { ...base, refund: await sealFor(refund as unknown as Json, [from, node.did]), at };
  if (body.by === 'courier') {
    if (!rules.courier) throw new AccordError('not_offered', 'we take returns only at the counter');
    const { listings } = await catalog(node), of = (sku: string) => { for (const l of listings.values()) { const v = l.variants.find(x => x.sku === sku); if (v?.package) return v.package; } throw new AccordError('not_offered', `${sku}: the package is not known, bring it yourself`); };
    Object.assign(terms, { courier: rules.courier, parcel: parcelOf(refund.items.map(i => ({ pkg: of(i.sku), units: i.quantity }))), arbiters: opts.arbiters, arbiter_fee_cap: opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP });
    return { profile: RETURN_COURIER_PROFILE, terms: terms as unknown as Json, ttlMs: QUOTE_TTL_MS };
  }
  return { profile: RETURN_PROFILE, terms: terms as unknown as Json, ttlMs: QUOTE_TTL_MS };
}

/** Acceptance of a return: our quote, the return plan with our term, keys, a trusted network. */
async function acceptReturn(node: Node, opts: ShopOptions, offer: Offer, myQuotes: Quote[]) {
  const q = myQuotes[0];
  if (!q || q.profile !== offer.profile) throw new AccordError('forbidden', 'our return quote is missing');
  const qt = q.terms as unknown as ReturnQuoteTerms, t = offer.terms as Body, p = t.payment as unknown as ChainPayment;
  const byCourier = offer.profile === RETURN_COURIER_PROFILE;
  if (offer.roles.seller !== node.did || (!byCourier && Object.keys(offer.roles).sort().join() !== 'buyer,seller')) throw new AccordError('forbidden', 'roles: buyer and seller');
  if (t.return_of !== qt.return_of) throw new AccordError('forbidden', 'the return is for another purchase');
  if ((p as unknown as Body)?.mode !== 'chain-escrow' || !opts.chains.includes((p as unknown as Body).chain as Did)) throw new AccordError('forbidden', 'payment must be an escrow of a trusted network');
  const full = await openPart<Refund>(qt.refund, node.keys), refund = full && plain(full);
  if (!refund || p.currency !== refund.currency) throw new AccordError('forbidden', 'the refund must be in the currency of the purchase');
  const got = closedDeals(node)[qt.return_of]?.got;
  if (!got || !sameRefund(refund, refundNow(node, qt.return_of, await goodsOf(node, qt.return_of), got, refund.items))) throw new AccordError('forbidden', 'another return of this purchase has been arranged meanwhile: ask for a new quote');
  if (byCourier) {
    checkCourierReturn(offer, { role: 'seller', quote: q, chains: opts.chains, arbiters: opts.arbiters });
    const price = await carriage(node, offer);
    if (!price || price.currency !== refund.currency || price.amount > qt.courier!.max) throw new AccordError('forbidden', `we pay for the carriage no more than ${qt.courier!.max}`);
  } else if (!same(p.plan, offer.profile === EXCHANGE_PROFILE ? exchangePlan({ bring_ms: qt.bring_ms, give_ms: qt.give_ms! }) : returnPlan(qt.bring_ms))) throw new AccordError('forbidden', 'the return plan does not follow our rules');
  if (p.keys.seller !== qt.deal_key || !p.pay_to.buyer) throw new AccordError('forbidden', 'the return plan does not follow our rules');
  const bought = (node.deals().deal(qt.return_of)?.agreement.offer.terms as Body | undefined)?.payment as unknown as ChainPayment | undefined, buyer = bought?.keys.buyer;
  // whoever brings the goods, the money goes to whoever paid (ADR 0147)
  if (!bought || p.pay_to.buyer.owner !== bought.pay_to.buyer?.owner) throw new AccordError('forbidden', 'the money goes back to the address in the purchase');
  if (refund.tax) {
    // without the buyer's signature the treasury does not give the tax back
    if (!buyer || !returnFits(buyer, t.tax_sig, { chain: node.party!.client.chain, purchase: { escrow: qt.return_of, payout: refund.tax.payout }, key: p.keys.buyer!, to: p.pay_to.buyer.owner, parts: refund.tax.parts })) throw new AccordError('forbidden', 'the return of the tax is not signed by the buyer');
  }
}

/** Concluded — lock the refund amount for whoever paid; the term to bring the goods has started. The buyer always gets a copy of the opening: they bring the goods, the money may be somebody else's (ADR 0147). */
async function lockReturn(node: Node, a: { offer: Offer }, log?: (s: string) => void): Promise<boolean> {
  const id = offerId(a.offer), t = a.offer.terms as Body, p = t.payment as unknown as ChainPayment;
  const q = a.offer.quotes.find(x => x.issuer === node.did)!, qt = q.terms as unknown as ReturnQuoteTerms;
  const refund = await openPart<Refund>(qt.refund, node.keys);
  const got = closedDeals(node)[qt.return_of]?.got;
  if (!refund || !got || !node.party) { log?.(`return ${id}: cannot lock`); return false; }
  const goods = await goodsOf(node, qt.return_of), fare = a.offer.profile === RETURN_COURIER_PROFILE ? (await carriage(node, a.offer))! : null;
  if (returned(node)[qt.return_of]?.some(r => r.id === id)) return true;
  // no wait between the check and the mark: two returns concluded at once cannot both get the money for the same goods
  try { if (!sameRefund(plain(refund), refundNow(node, qt.return_of, goods, got, refund.items))) throw new Error('the sum has changed'); }
  catch (e) { log?.(`return ${id}: another return of this purchase came first: ${(e as Error).message}`); return false; }
  locking.add(id); writeJson(returnedFile(node), { ...returned(node), [qt.return_of]: [...returned(node)[qt.return_of] ?? [], { ...refund, id }] });
  const paid = refund.tax ? node.party.taxPaid(qt.return_of, refund.tax.payout) : null;
  if (paid) node.taxBack.expect({ escrow: id, payout: 0 }, { purchase: paid, parts: refund.tax!.parts, sig: t.tax_sig as string });
  const r = await node.party.lock(id, { plan: p.plan, keys: p.keys, currency: refund.currency, lines: [{ cap: refund.amount, to: p.pay_to.buyer!, copy: a.offer.roles.buyer! }, ...(fare ? [{ cap: fare.amount, to: p.pay_to.carrier! }] : [])] }).catch(err => ({ ok: false, error: (err as Error).message }));
  // locked — the mark stays: the deal itself appears in the network a moment later
  if (!r.ok) { node.taxBack.forget(id); locking.delete(id); const all = returned(node); writeJson(returnedFile(node), { ...all, [qt.return_of]: all[qt.return_of]!.filter(r => r.id !== id) }); }
  log?.(r.ok ? `return for ${qt.return_of}: ${refund.amount} locked for the buyer` : `the refund is not locked: ${r.error}`);
  return r.ok;
}

/**
 * Accept a return at the counter: the goods are inspected (inspect gets the list of what must be brought) — the terminal confirms the meeting called by the buyer's
 * phone. The signature stays with the buyer: they put it into the network themselves, and the money goes to them.
 */
export function acceptReturnAtCounter(node: Node, id: HashId, link: ProximityLink, inspect: (items: ReturnItem[]) => boolean = () => true) {
  const items = Object.values(returned(node)).flat().find(r => r.id === id)?.items ?? [];
  return node.answerMeeting(link, r => r.escrow === id && r.peerRole === 'buyer' && inspect(items));
}

/** An exchange: the old goods are with us — give the other ones; the buyer's phone signs that it has them, and our pledge comes back. */
export async function giveExchange(node: Node, id: HashId, link: ProximityLink) {
  if (!node.hasFact(id, 'handed_back', 'buyer') || !node.party?.deal(id)?.lines.some(l => l.payout === PAYOUT_RETURN.buyer && l.state === 'locked')) throw new Error('nothing to exchange: the goods are not back, or the money has already gone to the buyer');
  const cosign = await node.meet(id, link, { with: 'buyer', role: 'seller' }) as unknown as Json;
  return node.fact(id, 'exchanged', { cosign }, 'seller');
}
/** The courier has brought the goods back: our terminal signs that they are here. The time for looking at them starts. */
export const takeFromCourier = (node: Node, id: HashId, link: ProximityLink) => node.answerMeeting(link, r => r.escrow === id && r.peerRole === 'carrier');
/** Looked at, all is well: the buyer and the courier are paid at once. */
export const acceptReturned = (node: Node, id: HashId) => node.fact(id, 'accepted', {}, 'seller');
/** Not the goods or not in the state they were bought in: the arbiter decides; its fee is our deposit, which comes back if we are right. */
export async function disputeReturned(node: Node, id: HashId, reason: string) {
  const offer = node.deals().deal(id)!.agreement.offer, seat = seatOf(offer)!, f = await node.fact(id, 'disputed', { reason }, 'seller');
  if (!f.ok) throw new Error(f.error ?? 'the network did not accept the dispute');
  const d = await node.deposit(id, 'seller', seat.fee.currency, [{ payout: PAYOUT.arbiter, cap: seat.fee.amount, to: seat.pay_to }]);
  if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
  return node.openDispute(id, reason);
}
