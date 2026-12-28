// Example: the shop's behavior in deals (quotes, reserve, acceptance, payment through the network). Profile commerce/v1.
// The shop seals the contents and prices for the buyer; it does not see the buyer's address, nor the delivery payment.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, distanceM, verifyDocumentPresentation, offerId, type Json, type Quote, type Offer, type HashId, type TrustView, type Document, type DocumentPresentation, type PresentedDocument, type ProximityLink } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import { Node, startServer, type DealBehavior } from '../../src/index.ts';
import { RETURN_PROFILE, returnPlan, type ReturnPolicy, PROFILE, PAYOUT, arbiterPayout, fulfillmentOf, type Fulfillment, money, same, checkArbiter, checkInsurance, checkPayment, parcelOf, checkParcel, openPart, sealFor, type Package, DEFAULT_POLICY, DEFAULT_FEE_CAP, type Body, type Money, type PlanPolicy, type InsuranceChoice, type GoodsPart, type InsurancePart, type ChainPayment } from '../commerce.ts';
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
  const listings = new Map<string, Listing>(), locations = new Map<string, Location>();
  for (const r of await node.log.list()) {
    if (r.type === 'commerce.listing') listings.set((r.body as unknown as Listing).product_code, r.body as unknown as Listing);
    if (r.type === 'commerce.location') locations.set((r.body as unknown as Location).code, r.body as unknown as Location);
  }
  return { listings, locations };
}

export function shopBehavior(node: Node, opts: ShopOptions): DealBehavior & { reserved(): Map<string, number> } {
  // reserve: quote id → { sku@location → quantity, until }
  const holds = new Map<string, { until: number; items: Map<string, number> }>();
  const sold = new Map<string, number>();
  // documents presented for a quote: request id → documents; at conclusion — moved to the deal (a node file)
  const quoteDocs = new Map<string, Document[]>();
  const reservedNow = () => {
    const m = new Map<string, number>();
    for (const [, h] of holds) if (h.until > Date.now()) for (const [k, n] of h.items) m.set(k, (m.get(k) ?? 0) + n);
    for (const [k, n] of sold) m.set(k, (m.get(k) ?? 0) + n);
    return m;
  };

  return {
    reserved: reservedNow,
    ...(opts.trust ? { powers: node.powerCheck(opts.trust) } : {}),

    async quote(req) {
      if ((req.body as Body | null)?.return_of !== undefined) return returnQuote(node, opts, req.from, req.id, (req.body as Body).return_of);
      const b = req.body as { items?: { product_code: string; sku: string; quantity: number }[]; ship_from?: string; fulfillment?: Fulfillment; near?: { lat_e6: number; lon_e6: number }; documents?: DocumentPresentation[] };
      if (!Array.isArray(b?.items) || !b.items.length) throw new AccordError('bad_request', 'items: [{ product_code, sku, quantity }], fulfillment?: delivery | pickup, near?: geo');
      const how: Fulfillment = b.fulfillment ?? 'delivery';
      if (how !== 'delivery' && how !== 'pickup') throw new AccordError('bad_request', 'fulfillment: delivery | pickup');
      const ways = opts.fulfillment ?? ['delivery'];
      if (!ways.includes(how)) throw new AccordError('not_offered', how === 'pickup' ? 'we have no pickup' : 'we have no delivery — pickup only');
      const pickup = how === 'pickup';
      const { listings, locations } = await catalog(node);
      const busy = reservedNow();
      const lines: Body[] = [];
      let currency: string | null = null, total = 0, max = 0;
      const want = new Map<string, number>();
      const parcelLines: Parameters<typeof parcelOf>[0] = [];
      const docs: Document[] = [];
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
        lines.push({ product_code: l.product_code, sku: v.sku, title: l.title, sale_unit: l.sale_unit, quantity: it.quantity,
          unit_price: v.price as unknown as Json, total: money(line, currency) as unknown as Json, max_total: money(lineMax, currency) as unknown as Json });
        want.set(v.sku, it.quantity);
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
      const from = candidates.find(code => [...want].every(([sku, q]) => {
        const v = [...listings.values()].flatMap(l => l.variants).find(x => x.sku === sku)!;
        const have = v.stock?.find(s => s.location === code)?.quantity ?? 0;
        return have - (busy.get(`${sku}@${code}`) ?? 0) >= q;
      }));
      if (!from || !locations.has(from)) throw new AccordError('out_of_stock', pickup ? 'no pickup location has the needed quantity' : 'no location has the needed quantity');
      const loc = locations.get(from)!;
      const ttl = QUOTE_TTL_MS;
      // contents and prices — only for the buyer (and us); open is what others need: location, parcel, rules
      const goods: GoodsPart = { items: lines, goods_total: money(total, currency!), goods_max_total: money(max, currency!) };
      const place: Body = { code: loc.code, name: loc.name, geo: loc.geo, ...(loc.address ? { address: loc.address } : {}), ...(loc.hours ? { hours: loc.hours } : {}) };
      const terms: Body = { goods: await sealFor(goods as unknown as Json, [req.from, node.did]), fulfillment: how,
        ...(pickup ? { pickup_at: place } : { ship_from: { code: loc.code, name: loc.name, geo: loc.geo }, parcel: parcelOf(parcelLines) as unknown as Json }), reserved_until: new Date(Date.now() + ttl).toISOString(), hold: req.id,
        deal_key: node.dealKey(`quote:${req.id}`), pay_to: node.payTo() as unknown as Json,
        ...(opts.returns ? { returns: opts.returns as unknown as Json } : {}),
        arbiters: opts.arbiters as unknown as Json, require_arbiter: opts.require_arbiter ?? false, arbiter_fee_cap: (opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as Json,
        ...(!pickup && opts.insurance && max >= (opts.insurance.min_goods ?? 0) ? { insurance: opts.insurance as unknown as Json } : {}) };
      // the reserve is held until the quote expires, the key is the request id (it also goes into the terms as hold)
      const hold = { until: Date.now() + ttl, items: new Map([...want].map(([sku, q]) => [`${sku}@${from}`, q])) };
      holds.set(req.id, hold);
      if (docs.length) quoteDocs.set(req.id, docs);
      return { profile: PROFILE, terms, ttlMs: ttl };
    },

    async accept(offer: Offer, ctx: { roles: string[]; myQuotes: Quote[] }) {
      if (offer.profile === RETURN_PROFILE) return acceptReturn(node, opts, offer, ctx.myQuotes);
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
        const extra = Object.keys(offer.roles).filter(r => !['buyer', 'seller', 'arbiter'].includes(r));
        if (extra.length) throw new AccordError('forbidden', `extra roles in a pickup deal: ${extra.join(', ')}`);
      } else {
        if (!same((t.delivery as Body | undefined)?.from, qt.ship_from)) throw new AccordError('forbidden', 'the terms do not match our quote');
        if (!offer.roles.carrier) throw new AccordError('forbidden', 'a carrier is required');
        checkParcel(offer);
      }
      const fee = checkArbiter(offer, { arbiters: opts.arbiters, require_arbiter: opts.require_arbiter ?? false });
      const ins = await checkInsurance(offer, fee, node.keys, mine.goods_max_total);
      const p = checkPayment(offer, { role: 'seller', quote: q, chains: opts.chains, policy: opts.policy ?? DEFAULT_POLICY, arbiter: fee !== null, insurance: !!offer.roles.insurer });
      if (p.currency !== mine.goods_max_total.currency) throw new AccordError('forbidden', 'wrong payment currency');
      void ins;
    },

    async escrow(e: DealEvent) {
      const d0 = node.deals().deal(e.escrow as HashId);
      // closing of the purchase — the days for a return are counted from it
      if (e.kind === 'closed' && d0 && d0.agreement.offer.profile === PROFILE) markClosed(node, e.escrow as HashId);
      // the buyer cancelled the order before the handover: the network returns their money, the goods are in stock again; the order is not packed
      if (e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'cancel' && d0 && d0.agreement.offer.profile === PROFILE) {
        const t = d0.agreement.offer.terms as Body;
        const from = (fulfillmentOf(d0.agreement.offer) === 'pickup' ? (t.pickup as Body).at as Body : (t.delivery as Body).from as Body).code as string;
        const goods = await openPart<GoodsPart>(t.goods, node.keys);
        for (const it of (goods?.items ?? []) as unknown as { sku: string; quantity: number }[]) sold.set(`${it.sku}@${from}`, Math.max(0, (sold.get(`${it.sku}@${from}`) ?? 0) - it.quantity));
        opts.log?.(`order ${e.escrow} cancelled by the buyer — not packing it`);
        return;
      }
      // a line opening arrived: the shop checks that the amount locked for it is the one in the quote,
      // and only then makes the deposits (arbiter's fee, insurance premium) — by itself, without requests
      if (e.kind !== 'line' || !e.line?.opening || e.line.opening.recipient.owner !== node.payTo().owner) return;
      const d = node.deals().deal(e.escrow as HashId);
      if (!d) return;
      const t = d.agreement.offer.terms as Body, p = t.payment as unknown as ChainPayment;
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
      if (a.offer.profile === RETURN_PROFILE) return lockReturn(node, a, opts.log);
      const t = a.offer.terms as Body;
      for (const q of a.offer.quotes) if (q.issuer === node.did) {
        const hold = (q.terms as Body).hold as string;
        holds.delete(hold);
        const ds = quoteDocs.get(hold);
        if (ds) { quoteDocs.delete(hold); saveDealDocuments(node, offerId(a.offer), ds); }
      }
      const from = (fulfillmentOf(a.offer) === 'pickup' ? (t.pickup as Body).at as Body : (t.delivery as Body).from as Body).code as string;
      const goods = await openPart<GoodsPart>(t.goods, node.keys);
      for (const it of (goods?.items ?? []) as unknown as { sku: string; quantity: number }[]) sold.set(`${it.sku}@${from}`, (sold.get(`${it.sku}@${from}`) ?? 0) + it.quantity);
    },
  };
}

/** The shop's deposits: the arbiter's fee (a guarantee in case of a loss) and the insurance premium. Not needed without an arbiter. */
export async function depositSeller(node: Node, id: HashId, log?: (s: string) => void) {
  const d = node.deals().deal(id);
  if (!d) return;
  const offer = d.agreement.offer, p = (offer.terms as Body).payment as unknown as ChainPayment;
  const lines: { payout: number; cap: number; to: ChainPayment['pay_to'][string] }[] = [];
  const fee = feeOf(offer);
  if (fee !== null && p.pay_to.arbiter) lines.push({ payout: arbiterPayout(fulfillmentOf(offer)), cap: fee, to: p.pay_to.arbiter });
  if (offer.roles.insurer && p.pay_to.insurer) {
    const iq = offer.quotes.find(q => q.issuer === offer.roles.insurer);
    const part = iq ? await openPart<InsurancePart>((iq.terms as Body).sealed, node.keys) : null;
    if (part) lines.push({ payout: PAYOUT.premium, cap: part.premium.amount, to: p.pay_to.insurer });
  }
  if (!lines.length) return;
  const r = await node.deposit(id, 'seller', p.currency, lines).catch(e => ({ ok: false, error: (e as Error).message }));
  log?.(r.ok ? `deposits made: ${lines.map(l => l.cap).join(' + ')}` : `failed to make the deposits: ${r.error}`);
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
  writeFileSync(docsFile(node), JSON.stringify(all));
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

/** The arbiter's fee from their quote in the offer; null — a deal without an arbiter. */
export function feeOf(offer: Offer): number | null {
  const arb = offer.roles.arbiter;
  const q = arb ? offer.quotes.find(x => x.issuer === arb) : undefined;
  return q ? ((q.terms as Body).fee as unknown as Money).amount : null;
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
  const arbiters: Did[] = [];
  followAccreditedArbiters(feed, arbiters);
  const s = startServer(node, Number(o.port ?? 7400), o.host ?? '127.0.0.1', { behavior: shopBehavior(node, { chains: [chainDid], arbiters, trust: () => feed.view, log: console.log,
    // --pickup: besides delivery — pickup from shops and pickup points
    ...(o.pickup ? { fulfillment: ['delivery', 'pickup'] as Fulfillment[] } : {}),
    // cargo insurance: --insurer <did>=<url>; premium no more than 3% and no more than 500 ₽
    ...(o.insurer?.includes('=') ? { insurance: { insurer: o.insurer.slice(0, o.insurer.indexOf('=')) as Did, url: o.insurer.slice(o.insurer.indexOf('=') + 1), premium_cap: { bp: 300, max: 50_000 } } } : {}) }) });
  console.log(`shop ${node.did} accepts quote requests and offers at http://${s.hostname}:${s.port}`);
}

// ---------- purchase return (commerce/return/v1) ----------
interface ReturnQuoteTerms { return_of: HashId; refund: Json; at: Body; bring_ms: number; deal_key: Did }
const closedFile = (node: Node) => join(node.dir, 'closed-deals.json');
const closedAt = (node: Node): Record<string, number> => existsSync(closedFile(node)) ? JSON.parse(readFileSync(closedFile(node), 'utf8')) as Record<string, number> : {};
function markClosed(node: Node, id: HashId) { const all = closedAt(node); if (!all[id]) { all[id] = Date.now(); writeFileSync(closedFile(node), JSON.stringify(all)); } }
const returnedFile = (node: Node) => join(node.dir, 'returns.json');
const returned = (node: Node): Record<string, HashId> => existsSync(returnedFile(node)) ? JSON.parse(readFileSync(returnedFile(node), 'utf8')) as Record<string, HashId> : {};

/**
 * Return quote: only to the buyer of this purchase, by the rules from our quote, within the term after the deal closed,
 * everything except goods by weight. We return what we received: the order amount. Bring the goods to a shop location (not a warehouse).
 */
async function returnQuote(node: Node, opts: ShopOptions, from: Did, reqId: string, id: unknown) {
  const d = typeof id === 'string' ? node.deals().deal(id as HashId) : null;
  if (!d || d.agreement.offer.profile !== PROFILE || d.agreement.offer.roles.buyer !== from) throw new AccordError('not_found', 'we have no such purchase with you');
  const mine = d.agreement.offer.quotes.find(q => q.issuer === node.did);
  const rules = (mine?.terms as Body | undefined)?.returns as unknown as ReturnPolicy | undefined;
  if (!rules) throw new AccordError('not_offered', 'this purchase cannot be returned');
  const closed = closedAt(node)[d.id], released = node.party?.deal(d.id)?.lines.some(l => l?.payout === PAYOUT.seller && (l.state === 'released' || l.state === 'claimed'));
  if (!closed || !released) throw new AccordError('forbidden', 'the purchase is not completed yet — cancel the order or open a dispute');
  if (Date.now() - closed > rules.days * 86_400_000) throw new AccordError('expired', `the return term — ${rules.days} days after the purchase — has passed`);
  if (returned(node)[d.id]) throw new AccordError('conflict', 'a return for this purchase has already been arranged');
  const goods = await openPart<GoodsPart>((d.agreement.offer.terms as Body).goods, node.keys);
  if (!goods) throw new AccordError('internal', 'cannot open the purchase contents');
  if ((goods.items as unknown as { sale_unit: string }[]).some(i => i.sale_unit === 'weight')) throw new AccordError('not_offered', 'goods sold by weight cannot be returned');
  const { locations } = await catalog(node);
  const t = d.agreement.offer.terms as Body;
  const at = fulfillmentOf(d.agreement.offer) === 'pickup' ? (t.pickup as Body).at as Body
    : (() => { const l = [...locations.values()].find(servesPickup); if (!l) throw new AccordError('not_offered', 'no location to bring the goods to'); return { code: l.code, name: l.name, geo: l.geo, ...(l.address ? { address: l.address } : {}) } as Body; })();
  const terms: ReturnQuoteTerms = { return_of: d.id, refund: await sealFor(goods.goods_total as unknown as Json, [from, node.did]), at, bring_ms: rules.bring_ms, deal_key: node.dealKey(`return:${reqId}`) };
  return { profile: RETURN_PROFILE, terms: terms as unknown as Json, ttlMs: QUOTE_TTL_MS };
}

/** Acceptance of a return: our quote, the return plan with our term, keys, a trusted network. */
async function acceptReturn(node: Node, opts: ShopOptions, offer: Offer, myQuotes: Quote[]) {
  const q = myQuotes[0];
  if (!q || q.profile !== RETURN_PROFILE) throw new AccordError('forbidden', 'our return quote is missing');
  const qt = q.terms as unknown as ReturnQuoteTerms, t = offer.terms as Body, p = t.payment as unknown as ChainPayment;
  if (offer.roles.seller !== node.did || Object.keys(offer.roles).sort().join() !== 'buyer,seller') throw new AccordError('forbidden', 'roles: buyer and seller');
  if (t.return_of !== qt.return_of || returned(node)[qt.return_of]) throw new AccordError('forbidden', 'the return is for another purchase or has already been arranged');
  if ((p as unknown as Body)?.mode !== 'chain-escrow' || !opts.chains.includes((p as unknown as Body).chain as Did)) throw new AccordError('forbidden', 'payment must be an escrow of a trusted network');
  if (!same(p.plan, returnPlan(qt.bring_ms)) || p.keys.seller !== qt.deal_key || !p.pay_to.buyer) throw new AccordError('forbidden', 'the return plan does not follow our rules');
}

/** Concluded — lock the refund amount for the buyer; the term to bring the goods has started. */
async function lockReturn(node: Node, a: { offer: Offer }, log?: (s: string) => void) {
  const id = offerId(a.offer), t = a.offer.terms as Body, p = t.payment as unknown as ChainPayment;
  const q = a.offer.quotes.find(x => x.issuer === node.did)!, qt = q.terms as unknown as ReturnQuoteTerms;
  const refund = await openPart<Money>(qt.refund, node.keys);
  if (!refund || !node.party) { log?.(`return ${id}: cannot lock`); return; }
  const r = await node.party.lock(id, { plan: p.plan, keys: p.keys, currency: refund.currency, lines: [{ cap: refund.amount, to: p.pay_to.buyer! }] });
  if (r.ok) { const all = returned(node); all[qt.return_of] = id; writeFileSync(returnedFile(node), JSON.stringify(all)); }
  log?.(r.ok ? `return for ${qt.return_of}: ${refund.amount} locked for the buyer` : `the refund is not locked: ${r.error}`);
}

/**
 * Accept a return at the counter: the goods are inspected (inspect) — the terminal confirms the meeting called by the buyer's
 * phone. The signature stays with the buyer: they put it into the network themselves, and the money goes to them.
 */
export function acceptReturnAtCounter(node: Node, id: HashId, link: ProximityLink, inspect: () => boolean = () => true) {
  return node.answerMeeting(link, r => r.escrow === id && r.peerRole === 'buyer' && inspect());
}
