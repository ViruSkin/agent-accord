// Пример: поведение магазина в сделках (котировки, резерв, согласие, оплата через сеть). Профиль commerce/v1.
// Состав и цены магазин запечатывает для покупателя; адрес покупателя он не видит; оплату доставки — тоже.
import { AoxError, type Json, type Quote, type Offer, type HashId } from 'aox-core';
import type { DealEvent } from '../../../aox-chain/src/index.ts';
import { Node, startServer, type DealBehavior } from '../../src/index.ts';
import { PROFILE, PAYOUT, money, same, checkArbiter, checkInsurance, checkPayment, parcelOf, checkParcel, openPart, sealFor, type Package, DEFAULT_POLICY, DEFAULT_FEE_CAP, type Body, type Money, type PlanPolicy, type InsuranceChoice, type GoodsPart, type InsurancePart, type ChainPayment } from '../commerce.ts';
import type { Did, ArbiterFeeCap } from 'aox-core';

export interface ShopOptions {
  /** Доверенные сети AOX (did сети из генезиса). */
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
  log?: (s: string) => void;
}

const QUOTE_TTL_MS = 10 * 60_000;

interface Variant { sku: string; price: Money; quantity?: number; stock?: { location: string; quantity: number }[]; package?: Package }
interface Listing { product_code: string; title: string; sale_unit: 'piece' | 'packed' | 'weight'; measure?: { unit: string; tolerance_pct?: number }; delivery_constraints?: { max_hours?: number }; variants: Variant[] }
interface Location { code: string; name: string; geo: { lat_e6: number; lon_e6: number } }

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
  const reservedNow = () => {
    const m = new Map<string, number>();
    for (const [, h] of holds) if (h.until > Date.now()) for (const [k, n] of h.items) m.set(k, (m.get(k) ?? 0) + n);
    for (const [k, n] of sold) m.set(k, (m.get(k) ?? 0) + n);
    return m;
  };

  return {
    reserved: reservedNow,

    async quote(req) {
      const b = req.body as { items?: { product_code: string; sku: string; quantity: number }[]; ship_from?: string };
      if (!Array.isArray(b?.items) || !b.items.length) throw new AoxError('bad_request', 'items: [{ product_code, sku, quantity }]');
      const { listings, locations } = await catalog(node);
      const busy = reservedNow();
      const lines: Body[] = [];
      let currency: string | null = null, total = 0, max = 0;
      const want = new Map<string, number>();
      const parcelLines: Parameters<typeof parcelOf>[0] = [];
      for (const it of b.items) {
        const l = listings.get(it.product_code);
        const v = l?.variants.find(x => x.sku === it.sku);
        if (!l || !v) throw new AoxError('not_found', `нет товара ${it.product_code}/${it.sku}`);
        if (!Number.isSafeInteger(it.quantity) || it.quantity <= 0) throw new AoxError('bad_request', 'quantity: целое > 0');
        currency ??= v.price.currency;
        if (v.price.currency !== currency) throw new AoxError('bad_request', 'разные валюты в одном заказе');
        // весовой: quantity в единицах measure (г), цена за 1000 единиц
        const line = l.sale_unit === 'weight' ? Math.ceil(v.price.amount * it.quantity / 1000) : v.price.amount * it.quantity;
        const tol = l.sale_unit === 'weight' ? (l.measure?.tolerance_pct ?? 0) : 0;
        const lineMax = Math.ceil(line * (100 + tol) / 100);
        total += line; max += lineMax;
        lines.push({ product_code: l.product_code, sku: v.sku, title: l.title, sale_unit: l.sale_unit, quantity: it.quantity,
          unit_price: v.price as unknown as Json, total: money(line, currency) as unknown as Json, max_total: money(lineMax, currency) as unknown as Json });
        want.set(v.sku, it.quantity);
        // посылка: для весовых упаковка — на 1000 единиц меры (кг), с допуском
        if (!v.package) throw new AoxError('bad_request', `у ${v.sku} не указана упаковка — посчитать доставку нельзя`);
        parcelLines.push({ pkg: v.package, units: l.sale_unit === 'weight' ? it.quantity * (100 + tol) / 100 / 1000 : it.quantity, ...(l.delivery_constraints?.max_hours ? { max_hours: l.delivery_constraints.max_hours } : {}) });
      }
      // точка отгрузки: указанная или первая, где хватает всего
      const candidates = b.ship_from ? [b.ship_from] : [...locations.keys()];
      const from = candidates.find(code => [...want].every(([sku, q]) => {
        const v = [...listings.values()].flatMap(l => l.variants).find(x => x.sku === sku)!;
        const have = v.stock?.find(s => s.location === code)?.quantity ?? 0;
        return have - (busy.get(`${sku}@${code}`) ?? 0) >= q;
      }));
      if (!from || !locations.has(from)) throw new AoxError('out_of_stock', 'нет нужного количества ни в одной точке');
      const loc = locations.get(from)!;
      const ttl = QUOTE_TTL_MS;
      // состав и цены — только покупателю (и нам); открыто то, что нужно другим: точка, посылка, правила
      const goods: GoodsPart = { items: lines, goods_total: money(total, currency!), goods_max_total: money(max, currency!) };
      const terms: Body = { goods: await sealFor(goods as unknown as Json, [req.from, node.did]), ship_from: { code: loc.code, name: loc.name, geo: loc.geo },
        parcel: parcelOf(parcelLines) as unknown as Json, reserved_until: new Date(Date.now() + ttl).toISOString(), hold: req.id,
        deal_key: node.dealKey(`quote:${req.id}`), pay_to: node.payTo() as unknown as Json,
        arbiters: opts.arbiters as unknown as Json, require_arbiter: opts.require_arbiter ?? false, arbiter_fee_cap: (opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as Json,
        ...(opts.insurance && max >= (opts.insurance.min_goods ?? 0) ? { insurance: opts.insurance as unknown as Json } : {}) };
      // резерв держим до срока котировки, ключ — id запроса (он же попадает в условия как hold)
      const hold = { until: Date.now() + ttl, items: new Map([...want].map(([sku, q]) => [`${sku}@${from}`, q])) };
      holds.set(req.id, hold);
      return { profile: PROFILE, terms, ttlMs: ttl };
    },

    async accept(offer: Offer, ctx: { roles: string[]; myQuotes: Quote[] }) {
      if (!ctx.roles.includes('seller')) throw new AoxError('forbidden', 'в этом соглашении мы должны быть продавцом');
      const t = offer.terms as Body;
      const q = ctx.myQuotes.find(x => x.id === t.seller_quote);
      if (!q) throw new AoxError('forbidden', 'в предложении нет нашей котировки');
      const qt = q.terms as Body;
      const mine = await openPart<GoodsPart>(qt.goods, node.keys), theirs = await openPart<GoodsPart>(t.goods, node.keys);
      if (!mine || !theirs || !same(theirs.items, mine.items) || !same(theirs.goods_max_total, mine.goods_max_total) || !same((t.delivery as Body | undefined)?.from, qt.ship_from))
        throw new AoxError('forbidden', 'условия не совпадают с нашей котировкой');
      if (!offer.roles.carrier) throw new AoxError('forbidden', 'нужна служба доставки');
      checkParcel(offer);
      const fee = checkArbiter(offer, { arbiters: opts.arbiters, require_arbiter: opts.require_arbiter ?? false });
      const ins = await checkInsurance(offer, fee, node.keys, mine.goods_max_total);
      const p = checkPayment(offer, { role: 'seller', quote: q, chains: opts.chains, policy: opts.policy ?? DEFAULT_POLICY, arbiter: fee !== null, insurance: !!offer.roles.insurer });
      if (p.currency !== mine.goods_max_total.currency) throw new AoxError('forbidden', 'валюта оплаты не та');
      void ins;
    },

    async escrow(e: DealEvent) {
      // пришло открытие строки: магазин сверяет, что для него заблокировано столько, сколько в котировке,
      // и только тогда вносит залоги (плата арбитру, страховой взнос) — сам, без запросов
      if (e.kind !== 'line' || !e.line?.opening || e.line.opening.recipient.owner !== node.payTo().owner) return;
      const d = node.deals().deal(e.escrow as HashId);
      if (!d) return;
      const t = d.agreement.offer.terms as Body, p = t.payment as unknown as ChainPayment;
      const goods = await openPart<GoodsPart>(t.goods, node.keys);
      if (e.line.payout === PAYOUT.seller) {
        if (!goods || e.line.opening.cap !== goods.goods_max_total.amount) { opts.log?.(`строка оплаты по ${e.escrow} не та — заказ не передаём`); return; }
        opts.log?.(`оплата по ${e.escrow} заблокирована для нас (${goods.goods_max_total.amount} ${p.currency}) — можно собирать`);
        await depositSeller(node, e.escrow as HashId, opts.log);
      }
      if (e.line.payout === PAYOUT.indemnity) opts.log?.(`страховщик внёс покрытие по ${e.escrow}: ${e.line.opening.cap}`);
    },

    async concluded(a) {
      const t = a.offer.terms as Body;
      for (const q of a.offer.quotes) if (q.issuer === node.did) holds.delete((q.terms as Body).hold as string);
      const from = ((t.delivery as Body).from as Body).code as string;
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
  if (fee !== null && p.pay_to.arbiter) lines.push({ payout: PAYOUT.arbiter, cap: fee, to: p.pay_to.arbiter });
  if (offer.roles.insurer && p.pay_to.insurer) {
    const iq = offer.quotes.find(q => q.issuer === offer.roles.insurer);
    const part = iq ? await openPart<InsurancePart>((iq.terms as Body).sealed, node.keys) : null;
    if (part) lines.push({ payout: PAYOUT.premium, cap: part.premium.amount, to: p.pay_to.insurer });
  }
  if (!lines.length) return;
  const r = await node.deposit(id, 'seller', p.currency, lines).catch(e => ({ ok: false, error: (e as Error).message }));
  log?.(r.ok ? `залоги внесены: ${lines.map(l => l.cap).join(' + ')}` : `не удалось внести залоги: ${r.error}`);
}

/** Плата арбитру из его котировки в предложении; null — сделка без арбитра. */
export function feeOf(offer: Offer): number | null {
  const arb = offer.roles.arbiter;
  const q = arb ? offer.quotes.find(x => x.issuer === arb) : undefined;
  return q ? ((q.terms as Body).fee as unknown as Money).amount : null;
}


if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' }, accreditor: { type: 'string', multiple: true }, insurer: { type: 'string' } } });
  if (!o.chain?.includes('=') || !o['chain-id'] || !o.accreditor?.length) { console.error('нужны --chain <did сети>=<url узла> --chain-id <имя сети> и --accreditor <did>=<url> (доверенные)'); process.exit(2); }
  const { TrustFeed } = await import('aox-core');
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
    // страховка груза: --insurer <did>=<url>; взнос не больше 3% и не больше 500 ₽
    ...(o.insurer?.includes('=') ? { insurance: { insurer: o.insurer.slice(0, o.insurer.indexOf('=')) as Did, url: o.insurer.slice(o.insurer.indexOf('=') + 1), premium_cap: { bp: 300, max: 50_000 } } } : {}) }) });
  console.log(`магазин ${node.did} принимает котировки и предложения на http://${s.hostname}:${s.port}`);
}
