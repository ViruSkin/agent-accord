// Пример: поведение магазина в сделках (котировки, резерв, согласие, оплата через сеть). Профиль commerce/v1.
// Состав и цены магазин запечатывает для покупателя; адрес покупателя он не видит; оплату доставки — тоже.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, distanceM, verifyDocumentPresentation, offerId, type Json, type Quote, type Offer, type HashId, type TrustView, type Document, type DocumentPresentation, type PresentedDocument, type ProximityLink } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import { Node, startServer, type DealBehavior } from '../../src/index.ts';
import { RETURN_PROFILE, returnPlan, type ReturnPolicy, PROFILE, PAYOUT, arbiterPayout, fulfillmentOf, type Fulfillment, money, same, checkArbiter, checkInsurance, checkPayment, parcelOf, checkParcel, openPart, sealFor, type Package, DEFAULT_POLICY, DEFAULT_FEE_CAP, type Body, type Money, type PlanPolicy, type InsuranceChoice, type GoodsPart, type InsurancePart, type ChainPayment } from '../commerce.ts';
import type { Did, ArbiterFeeCap } from 'accord-core';

export interface ShopOptions {
  /** Доверенные сети Accord (did сети из генезиса). */
  chains: Did[];
  /** Арбитры, которых магазин принимает (сообщаются в котировке). */
  arbiters: Did[];
  /** Без арбитра не продаём. По умолчанию — нет: сделка без арбитра возможна, если общего нет. */
  require_arbiter?: boolean;
  /** Сколько магазин готов платить арбитру, если проиграет спор. По умолчанию — 5% и не больше 1000 ₽. */
  arbiter_fee_cap?: ArbiterFeeCap;
  /** Страховка груза: страховщик и потолок взноса. Действует, только если в сделке есть арбитр. */
  insurance?: InsuranceChoice | null;
  policy?: PlanPolicy;
  /** Как магазин отдаёт заказы: доставка, самовывоз из своих точек (магазин, пункт выдачи) или оба. По умолчанию — только доставка. */
  fulfillment?: Fulfillment[];
  /**
   * Позиции «по документу» (ADR 0014): картина доверия для паспортов подписавших и правило магазина, чьи подписи
   * он принимает (например, аптека — врач с правом назначать и клиника). Возвращает причину отказа или null.
   */
  documents?: { view: TrustView; accept(d: Extract<PresentedDocument, { ok: true }>): string | null };
  /** Возврат купленного (commerce/return/v1): правила открыты в котировке. Нет — магазин возвратов не принимает. */
  returns?: ReturnPolicy;
  log?: (s: string) => void;
}

const QUOTE_TTL_MS = 10 * 60_000;

interface Variant { sku: string; price: Money; quantity?: number; stock?: { location: string; quantity: number }[]; package?: Package }
interface Listing { product_code: string; title: string; sale_unit: 'piece' | 'packed' | 'weight'; measure?: { unit: string; tolerance_pct?: number }; delivery_constraints?: { max_hours?: number };
  /** Позиция только для части способов (например, только самовывоз); нет поля — как у магазина. */
  fulfillment?: Fulfillment[];
  /**
   * Продаётся только по документу владельца: вид документа, поля, которые должны совпасть, и поле с количеством на одно
   * погашение. Сам вид и поля — из схемы выдавшего (например, рецепт клиники); магазину они — просто строки.
   */
  requires_document?: DocumentRequirement;
  variants: Variant[] }
export interface DocumentRequirement { type: string; fields: Record<string, Json>; quantity_field?: string }
interface Location { code: string; name: string; kind?: 'store' | 'warehouse' | 'pickup'; address?: string; hours?: string; geo: { lat_e6: number; lon_e6: number } }
/** Откуда можно забрать самому: магазин и пункт выдачи, не склад. */
const servesPickup = (l: Location) => l.kind === 'store' || l.kind === 'pickup';

/** Действующие позиции и точки магазина — из его собственного журнала (последняя запись по ключу). */
async function catalog(node: Node) {
  const listings = new Map<string, Listing>(), locations = new Map<string, Location>();
  for (const r of await node.log.list()) {
    if (r.type === 'commerce.listing') listings.set((r.body as unknown as Listing).product_code, r.body as unknown as Listing);
    if (r.type === 'commerce.location') locations.set((r.body as unknown as Location).code, r.body as unknown as Location);
  }
  return { listings, locations };
}

export function shopBehavior(node: Node, opts: ShopOptions): DealBehavior & { reserved(): Map<string, number> } {
  // резерв: quote id → { sku@location → количество, до }
  const holds = new Map<string, { until: number; items: Map<string, number> }>();
  const sold = new Map<string, number>();
  // документы, предъявленные к котировке: id запроса → документы; при заключении — к сделке (файл узла)
  const quoteDocs = new Map<string, Document[]>();
  const reservedNow = () => {
    const m = new Map<string, number>();
    for (const [, h] of holds) if (h.until > Date.now()) for (const [k, n] of h.items) m.set(k, (m.get(k) ?? 0) + n);
    for (const [k, n] of sold) m.set(k, (m.get(k) ?? 0) + n);
    return m;
  };

  return {
    reserved: reservedNow,

    async quote(req) {
      if ((req.body as Body | null)?.return_of !== undefined) return returnQuote(node, opts, req.from, req.id, (req.body as Body).return_of);
      const b = req.body as { items?: { product_code: string; sku: string; quantity: number }[]; ship_from?: string; fulfillment?: Fulfillment; near?: { lat_e6: number; lon_e6: number }; documents?: DocumentPresentation[] };
      if (!Array.isArray(b?.items) || !b.items.length) throw new AccordError('bad_request', 'items: [{ product_code, sku, quantity }], fulfillment?: delivery | pickup, near?: geo');
      const how: Fulfillment = b.fulfillment ?? 'delivery';
      if (how !== 'delivery' && how !== 'pickup') throw new AccordError('bad_request', 'fulfillment: delivery | pickup');
      const ways = opts.fulfillment ?? ['delivery'];
      if (!ways.includes(how)) throw new AccordError('not_offered', how === 'pickup' ? 'самовывоза у нас нет' : 'доставки у нас нет — только самовывоз');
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
        if (!l || !v) throw new AccordError('not_found', `нет товара ${it.product_code}/${it.sku}`);
        if (l.requires_document) docs.push(await checkDocument(node, opts, l.requires_document, it.quantity, b.documents ?? [], req.from, l.title));
        if (l.fulfillment && !l.fulfillment.includes(how)) throw new AccordError('not_offered', `«${l.title}» — только ${l.fulfillment.map(f => f === 'pickup' ? 'самовывоз' : 'доставка').join(' или ')}`);
        if (!Number.isSafeInteger(it.quantity) || it.quantity <= 0) throw new AccordError('bad_request', 'quantity: целое > 0');
        currency ??= v.price.currency;
        if (v.price.currency !== currency) throw new AccordError('bad_request', 'разные валюты в одном заказе');
        // весовой: quantity в единицах measure (г), цена за 1000 единиц
        const line = l.sale_unit === 'weight' ? Math.ceil(v.price.amount * it.quantity / 1000) : v.price.amount * it.quantity;
        const tol = l.sale_unit === 'weight' ? (l.measure?.tolerance_pct ?? 0) : 0;
        const lineMax = Math.ceil(line * (100 + tol) / 100);
        total += line; max += lineMax;
        lines.push({ product_code: l.product_code, sku: v.sku, title: l.title, sale_unit: l.sale_unit, quantity: it.quantity,
          unit_price: v.price as unknown as Json, total: money(line, currency) as unknown as Json, max_total: money(lineMax, currency) as unknown as Json });
        want.set(v.sku, it.quantity);
        // посылка: для весовых упаковка — на 1000 единиц меры (кг), с допуском. При самовывозе посылки нет
        if (pickup) continue;
        if (!v.package) throw new AccordError('bad_request', `у ${v.sku} не указана упаковка — посчитать доставку нельзя`);
        parcelLines.push({ pkg: v.package, units: l.sale_unit === 'weight' ? it.quantity * (100 + tol) / 100 / 1000 : it.quantity, ...(l.delivery_constraints?.max_hours ? { max_hours: l.delivery_constraints.max_hours } : {}) });
      }
      // точка отгрузки: указанная или первая, где хватает всего; при самовывозе — только магазины и пункты выдачи, ближайшие к покупателю первыми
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
      if (!from || !locations.has(from)) throw new AccordError('out_of_stock', pickup ? 'нет нужного количества ни в одной точке самовывоза' : 'нет нужного количества ни в одной точке');
      const loc = locations.get(from)!;
      const ttl = QUOTE_TTL_MS;
      // состав и цены — только покупателю (и нам); открыто то, что нужно другим: точка, посылка, правила
      const goods: GoodsPart = { items: lines, goods_total: money(total, currency!), goods_max_total: money(max, currency!) };
      const place: Body = { code: loc.code, name: loc.name, geo: loc.geo, ...(loc.address ? { address: loc.address } : {}), ...(loc.hours ? { hours: loc.hours } : {}) };
      const terms: Body = { goods: await sealFor(goods as unknown as Json, [req.from, node.did]), fulfillment: how,
        ...(pickup ? { pickup_at: place } : { ship_from: { code: loc.code, name: loc.name, geo: loc.geo }, parcel: parcelOf(parcelLines) as unknown as Json }), reserved_until: new Date(Date.now() + ttl).toISOString(), hold: req.id,
        deal_key: node.dealKey(`quote:${req.id}`), pay_to: node.payTo() as unknown as Json,
        ...(opts.returns ? { returns: opts.returns as unknown as Json } : {}),
        arbiters: opts.arbiters as unknown as Json, require_arbiter: opts.require_arbiter ?? false, arbiter_fee_cap: (opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as Json,
        ...(!pickup && opts.insurance && max >= (opts.insurance.min_goods ?? 0) ? { insurance: opts.insurance as unknown as Json } : {}) };
      // резерв держим до срока котировки, ключ — id запроса (он же попадает в условия как hold)
      const hold = { until: Date.now() + ttl, items: new Map([...want].map(([sku, q]) => [`${sku}@${from}`, q])) };
      holds.set(req.id, hold);
      if (docs.length) quoteDocs.set(req.id, docs);
      return { profile: PROFILE, terms, ttlMs: ttl };
    },

    async accept(offer: Offer, ctx: { roles: string[]; myQuotes: Quote[] }) {
      if (offer.profile === RETURN_PROFILE) return acceptReturn(node, opts, offer, ctx.myQuotes);
      if (!ctx.roles.includes('seller')) throw new AccordError('forbidden', 'в этом соглашении мы должны быть продавцом');
      const t = offer.terms as Body;
      const q = ctx.myQuotes.find(x => x.id === t.seller_quote);
      if (!q) throw new AccordError('forbidden', 'в предложении нет нашей котировки');
      const qt = q.terms as Body;
      const mine = await openPart<GoodsPart>(qt.goods, node.keys), theirs = await openPart<GoodsPart>(t.goods, node.keys);
      if (!mine || !theirs || !same(theirs.items, mine.items) || !same(theirs.goods_max_total, mine.goods_max_total)) throw new AccordError('forbidden', 'условия не совпадают с нашей котировкой');
      const how = fulfillmentOf(offer);
      if (how !== (qt.fulfillment ?? 'delivery')) throw new AccordError('forbidden', 'способ получения не тот, что в нашей котировке');
      if (how === 'pickup') {
        // самовывоз: точка — из нашей котировки; ни доставки, ни страховщика груза, ни адреса покупателя
        if (!same((t.pickup as Body | undefined)?.at, qt.pickup_at)) throw new AccordError('forbidden', 'точка самовывоза не та, что в нашей котировке');
        const extra = Object.keys(offer.roles).filter(r => !['buyer', 'seller', 'arbiter'].includes(r));
        if (extra.length) throw new AccordError('forbidden', `при самовывозе в сделке лишние роли: ${extra.join(', ')}`);
      } else {
        if (!same((t.delivery as Body | undefined)?.from, qt.ship_from)) throw new AccordError('forbidden', 'условия не совпадают с нашей котировкой');
        if (!offer.roles.carrier) throw new AccordError('forbidden', 'нужна служба доставки');
        checkParcel(offer);
      }
      const fee = checkArbiter(offer, { arbiters: opts.arbiters, require_arbiter: opts.require_arbiter ?? false });
      const ins = await checkInsurance(offer, fee, node.keys, mine.goods_max_total);
      const p = checkPayment(offer, { role: 'seller', quote: q, chains: opts.chains, policy: opts.policy ?? DEFAULT_POLICY, arbiter: fee !== null, insurance: !!offer.roles.insurer });
      if (p.currency !== mine.goods_max_total.currency) throw new AccordError('forbidden', 'валюта оплаты не та');
      void ins;
    },

    async escrow(e: DealEvent) {
      const d0 = node.deals().deal(e.escrow as HashId);
      // закрытие покупки — с него считаются дни возврата
      if (e.kind === 'closed' && d0 && d0.agreement.offer.profile === PROFILE) markClosed(node, e.escrow as HashId);
      // покупатель отменил заказ до передачи: деньги ему вернёт сеть, товар — снова в наличии; заказ не собираем
      if (e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'cancel' && d0 && d0.agreement.offer.profile === PROFILE) {
        const t = d0.agreement.offer.terms as Body;
        const from = (fulfillmentOf(d0.agreement.offer) === 'pickup' ? (t.pickup as Body).at as Body : (t.delivery as Body).from as Body).code as string;
        const goods = await openPart<GoodsPart>(t.goods, node.keys);
        for (const it of (goods?.items ?? []) as unknown as { sku: string; quantity: number }[]) sold.set(`${it.sku}@${from}`, Math.max(0, (sold.get(`${it.sku}@${from}`) ?? 0) - it.quantity));
        opts.log?.(`заказ ${e.escrow} отменён покупателем — не собираем`);
        return;
      }
      // пришло открытие строки: магазин сверяет, что для него заблокировано столько, сколько в котировке,
      // и только тогда вносит залоги (плата арбитру, страховой взнос) — сам, без запросов
      if (e.kind !== 'line' || !e.line?.opening || e.line.opening.recipient.owner !== node.payTo().owner) return;
      const d = node.deals().deal(e.escrow as HashId);
      if (!d) return;
      const t = d.agreement.offer.terms as Body, p = t.payment as unknown as ChainPayment;
      const goods = await openPart<GoodsPart>(t.goods, node.keys);
      const pickup = fulfillmentOf(d.agreement.offer) === 'pickup';
      if (e.line.payout === PAYOUT.seller) {
        if (!goods || e.line.opening.cap !== goods.goods_max_total.amount) { opts.log?.(`строка оплаты по ${e.escrow} не та — заказ не передаём`); return; }
        opts.log?.(`оплата по ${e.escrow} заблокирована для нас (${goods.goods_max_total.amount} ${p.currency}) — можно собирать${pickup ? ' к выдаче' : ''}`);
        await depositSeller(node, e.escrow as HashId, opts.log);
      }
      if (!pickup && e.line.payout === PAYOUT.indemnity) opts.log?.(`страховщик внёс покрытие по ${e.escrow}: ${e.line.opening.cap}`);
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

/** Залоги магазина: плата арбитру (гарантия на случай проигрыша) и страховой взнос. Без арбитра — не нужны. */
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
  log?.(r.ok ? `залоги внесены: ${lines.map(l => l.cap).join(' + ')}` : `не удалось внести залоги: ${r.error}`);
}

// ---------- позиции «по документу» (ADR 0014) ----------

/** Проверить, что покупатель предъявил свой действующий документ для позиции и его ещё можно погасить. */
async function checkDocument(node: Node, opts: ShopOptions, need: DocumentRequirement, quantity: number, shown: DocumentPresentation[], holder: string, title: string): Promise<Document> {
  if (!opts.documents) throw new AccordError('not_offered', `«${title}» продаётся по документу, а документы мы не проверяем`);
  const cands = shown.filter(p => p?.document?.type === need.type);
  if (!cands.length) throw new AccordError('document_required', `«${title}»: нужен документ ${need.type}`);
  const why: string[] = [];
  for (const p of cands) {
    const v = verifyDocumentPresentation(p, holder as never, opts.documents.view);
    if (!v.ok) { why.push(v.errors.join('; ')); continue; }
    const bad = Object.entries(need.fields).find(([k, val]) => !same(v.fields[k], val));
    if (bad) { why.push(`поле ${bad[0]} не совпадает`); continue; }
    if (need.quantity_field && !(typeof v.fields[need.quantity_field] === 'number' && (v.fields[need.quantity_field] as number) >= quantity)) { why.push(`по документу меньше, чем ${quantity}`); continue; }
    const no = opts.documents.accept(v);
    if (no) { why.push(no); continue; }
    if (v.document.uses) {
      const st = await node.documentUseState(v.document);
      if (st.next === null) { why.push('документ уже погашен полностью'); continue; }
      if (st.ready_at > Date.now()) { why.push(`следующее погашение — не раньше ${new Date(st.ready_at).toISOString()}`); continue; }
    }
    return v.document;
  }
  throw new AccordError('forbidden', `«${title}»: документ не подходит — ${why.join(' | ')}`);
}

const docsFile = (node: Node) => join(node.dir, 'deal-documents.json');
function saveDealDocuments(node: Node, id: HashId, docs: Document[]) {
  const all = existsSync(docsFile(node)) ? JSON.parse(readFileSync(docsFile(node), 'utf8')) as Record<string, Document[]> : {};
  all[id] = docs;
  writeFileSync(docsFile(node), JSON.stringify(all));
}
/** Документы, по которым продана позиция в этой сделке. */
export function dealDocuments(node: Node, id: HashId): Document[] {
  return existsSync(docsFile(node)) ? (JSON.parse(readFileSync(docsFile(node), 'utf8')) as Record<string, Document[]>)[id] ?? [] : [];
}

/**
 * Погасить документы сделки в сети — перед тем как отдать товар. Сеть не примет повтор (тот же рецепт в другой аптеке)
 * и погашение раньше интервала. Если погасить не удалось — товар не отдаём (сделка вернёт деньги по сроку).
 */
export async function useDealDocuments(node: Node, id: HashId): Promise<{ ok: boolean; error: string | null }> {
  for (const d of dealDocuments(node, id)) {
    const r = await node.useDocument(d);
    if (!r.ok) return { ok: false, error: r.error };
  }
  return { ok: true, error: null };
}

/**
 * Самовывоз: выдать заказ у прилавка. Терминал магазина вызывает встречу по ближнему каналу (Bluetooth LE, NFC,
 * ADR 0026), телефон покупателя подтверждает; подтверждение — в факт `collected`, сеть проверяет подпись покупателя
 * на этот вызов. Без встречи по сроку ничего не выплачивается.
 */
export async function handOut(node: Node, id: HashId, link: ProximityLink) {
  const cosign = await node.meet(id, link, { with: 'buyer', role: 'seller' }) as unknown as Json;   // встреча — до погашения документов
  const u = await useDealDocuments(node, id);
  if (!u.ok) return { id: '' as HashId, ok: false, error: `документ не погашен: ${u.error}`, height: 0 };
  return node.fact(id, 'collected', { cosign });
}

/** Плата арбитру из его котировки в предложении; null — сделка без арбитра. */
export function feeOf(offer: Offer): number | null {
  const arb = offer.roles.arbiter;
  const q = arb ? offer.quotes.find(x => x.issuer === arb) : undefined;
  return q ? ((q.terms as Body).fee as unknown as Money).amount : null;
}


if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' }, accreditor: { type: 'string', multiple: true }, insurer: { type: 'string' }, pickup: { type: 'boolean' } } });
  if (!o.chain?.includes('=') || !o['chain-id'] || !o.accreditor?.length) { console.error('нужны --chain <did сети>=<url узла> --chain-id <имя сети> и --accreditor <did>=<url> (доверенные)'); process.exit(2); }
  const { TrustFeed } = await import('accord-core');
  const { followAccreditedArbiters } = await import('../commerce.ts');
  const __node = await Node.open(o.data ?? 'data/shop');
  const node = __node;
  const chainDid = o.chain.slice(0, o.chain.indexOf('=')) as Did;
  await node.connectChain({ url: o.chain.slice(o.chain.indexOf('=') + 1), chain: o['chain-id'] });
  // арбитры — все, кого сейчас аккредитовали доверенные аккредиторы (подписка на их журналы)
  const accreditors = Object.fromEntries(o.accreditor.map(a => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]));
  const feed = new TrustFeed(node.keys, accreditors as Record<Did, string>);
  await feed.start();
  const arbiters: Did[] = [];
  followAccreditedArbiters(feed, arbiters);
  const s = startServer(node, Number(o.port ?? 7400), o.host ?? '127.0.0.1', { behavior: shopBehavior(node, { chains: [chainDid], arbiters, log: console.log,
    // --pickup: кроме доставки — самовывоз из магазинов и пунктов выдачи
    ...(o.pickup ? { fulfillment: ['delivery', 'pickup'] as Fulfillment[] } : {}),
    // страховка груза: --insurer <did>=<url>; взнос не больше 3% и не больше 500 ₽
    ...(o.insurer?.includes('=') ? { insurance: { insurer: o.insurer.slice(0, o.insurer.indexOf('=')) as Did, url: o.insurer.slice(o.insurer.indexOf('=') + 1), premium_cap: { bp: 300, max: 50_000 } } } : {}) }) });
  console.log(`магазин ${node.did} принимает котировки и предложения на http://${s.hostname}:${s.port}`);
}

// ---------- возврат купленного (commerce/return/v1) ----------
interface ReturnQuoteTerms { return_of: HashId; refund: Json; at: Body; bring_ms: number; deal_key: Did }
const closedFile = (node: Node) => join(node.dir, 'closed-deals.json');
const closedAt = (node: Node): Record<string, number> => existsSync(closedFile(node)) ? JSON.parse(readFileSync(closedFile(node), 'utf8')) as Record<string, number> : {};
function markClosed(node: Node, id: HashId) { const all = closedAt(node); if (!all[id]) { all[id] = Date.now(); writeFileSync(closedFile(node), JSON.stringify(all)); } }
const returnedFile = (node: Node) => join(node.dir, 'returns.json');
const returned = (node: Node): Record<string, HashId> => existsSync(returnedFile(node)) ? JSON.parse(readFileSync(returnedFile(node), 'utf8')) as Record<string, HashId> : {};

/**
 * Котировка возврата: только покупателю этой покупки, по правилам из нашей котировки, в срок после закрытия сделки,
 * всё, кроме весового товара. Возвращаем то, что получили: сумму заказа. Сдать — в точку магазина (не склад).
 */
async function returnQuote(node: Node, opts: ShopOptions, from: Did, reqId: string, id: unknown) {
  const d = typeof id === 'string' ? node.deals().deal(id as HashId) : null;
  if (!d || d.agreement.offer.profile !== PROFILE || d.agreement.offer.roles.buyer !== from) throw new AccordError('not_found', 'такой покупки у нас с вами нет');
  const mine = d.agreement.offer.quotes.find(q => q.issuer === node.did);
  const rules = (mine?.terms as Body | undefined)?.returns as unknown as ReturnPolicy | undefined;
  if (!rules) throw new AccordError('not_offered', 'по этой покупке возврат не предусмотрен');
  const closed = closedAt(node)[d.id], released = node.party?.deal(d.id)?.lines.some(l => l?.payout === PAYOUT.seller && (l.state === 'released' || l.state === 'claimed'));
  if (!closed || !released) throw new AccordError('forbidden', 'покупка ещё не завершена — отмените заказ или откройте спор');
  if (Date.now() - closed > rules.days * 86_400_000) throw new AccordError('expired', `срок возврата — ${rules.days} дн. после покупки — прошёл`);
  if (returned(node)[d.id]) throw new AccordError('conflict', 'возврат по этой покупке уже оформлен');
  const goods = await openPart<GoodsPart>((d.agreement.offer.terms as Body).goods, node.keys);
  if (!goods) throw new AccordError('internal', 'не открыть состав покупки');
  if ((goods.items as unknown as { sale_unit: string }[]).some(i => i.sale_unit === 'weight')) throw new AccordError('not_offered', 'весовой товар не возвращается');
  const { locations } = await catalog(node);
  const t = d.agreement.offer.terms as Body;
  const at = fulfillmentOf(d.agreement.offer) === 'pickup' ? (t.pickup as Body).at as Body
    : (() => { const l = [...locations.values()].find(servesPickup); if (!l) throw new AccordError('not_offered', 'нет точки, куда принести'); return { code: l.code, name: l.name, geo: l.geo, ...(l.address ? { address: l.address } : {}) } as Body; })();
  const terms: ReturnQuoteTerms = { return_of: d.id, refund: await sealFor(goods.goods_total as unknown as Json, [from, node.did]), at, bring_ms: rules.bring_ms, deal_key: node.dealKey(`return:${reqId}`) };
  return { profile: RETURN_PROFILE, terms: terms as unknown as Json, ttlMs: QUOTE_TTL_MS };
}

/** Согласие на возврат: наша котировка, план возврата по нашему сроку, ключи, доверенная сеть. */
async function acceptReturn(node: Node, opts: ShopOptions, offer: Offer, myQuotes: Quote[]) {
  const q = myQuotes[0];
  if (!q || q.profile !== RETURN_PROFILE) throw new AccordError('forbidden', 'нет нашей котировки возврата');
  const qt = q.terms as unknown as ReturnQuoteTerms, t = offer.terms as Body, p = t.payment as unknown as ChainPayment;
  if (offer.roles.seller !== node.did || Object.keys(offer.roles).sort().join() !== 'buyer,seller') throw new AccordError('forbidden', 'роли: buyer и seller');
  if (t.return_of !== qt.return_of || returned(node)[qt.return_of]) throw new AccordError('forbidden', 'возврат не по той покупке или уже оформлен');
  if ((p as unknown as Body)?.mode !== 'chain-escrow' || !opts.chains.includes((p as unknown as Body).chain as Did)) throw new AccordError('forbidden', 'оплата — эскроу доверенной сети');
  if (!same(p.plan, returnPlan(qt.bring_ms)) || p.keys.seller !== qt.deal_key || !p.pay_to.buyer) throw new AccordError('forbidden', 'план возврата не по нашим правилам');
}

/** Заключено — блокируем сумму возврата для покупателя; срок «принести» пошёл. */
async function lockReturn(node: Node, a: { offer: Offer }, log?: (s: string) => void) {
  const id = offerId(a.offer), t = a.offer.terms as Body, p = t.payment as unknown as ChainPayment;
  const q = a.offer.quotes.find(x => x.issuer === node.did)!, qt = q.terms as unknown as ReturnQuoteTerms;
  const refund = await openPart<Money>(qt.refund, node.keys);
  if (!refund || !node.party) { log?.(`возврат ${id}: не заблокировать`); return; }
  const r = await node.party.lock(id, { plan: p.plan, keys: p.keys, currency: refund.currency, lines: [{ cap: refund.amount, to: p.pay_to.buyer! }] });
  if (r.ok) { const all = returned(node); all[qt.return_of] = id; writeFileSync(returnedFile(node), JSON.stringify(all)); }
  log?.(r.ok ? `возврат по ${qt.return_of}: ${refund.amount} заблокировано для покупателя` : `возврат не заблокирован: ${r.error}`);
}

/**
 * Принять возврат у прилавка: товар осмотрен (inspect) — терминал подтверждает встречу, которую вызвал телефон
 * покупателя. Подпись остаётся у покупателя: он сам кладёт её в сеть, и деньги уходят ему.
 */
export function acceptReturnAtCounter(node: Node, id: HashId, link: ProximityLink, inspect: () => boolean = () => true) {
  return node.answerMeeting(link, r => r.escrow === id && r.peerRole === 'buyer' && inspect());
}
