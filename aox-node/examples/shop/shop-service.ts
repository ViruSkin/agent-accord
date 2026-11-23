// Пример: поведение магазина в сделках (котировки, резерв, согласие). Профиль commerce/v0.
import { AoxError, type Json, type Quote, type Offer } from 'aox-core';
import { Node, startServer, type DealBehavior } from '../../src/index.ts';
import { PROFILE, money, same, commercePlan, samePlan, checkArbiter, checkInsurance, depositFor, parcelOf, checkParcel, type Package, DEFAULT_POLICY, DEFAULT_FEE_CAP, type Body, type Money, type PlanPolicy, type Insurance, type InsuranceChoice } from '../commerce.ts';
import type { Did, EscrowPlan, EscrowUpdate, ArbiterFeeCap } from 'aox-core';

export interface ShopOptions {
  ledgers: Did[];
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
      const terms: Body = { items: lines as unknown as Json, ship_from: { code: loc.code, name: loc.name, geo: loc.geo }, goods_total: money(total, currency!) as unknown as Json,
        goods_max_total: money(max, currency!) as unknown as Json, parcel: parcelOf(parcelLines) as unknown as Json, reserved_until: new Date(Date.now() + ttl).toISOString(), hold: req.id,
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
      if (!same(t.items, qt.items) || !same(t.goods_max_total, qt.goods_max_total) || !same((t.delivery as Body | undefined)?.from, qt.ship_from))
        throw new AoxError('forbidden', 'условия не совпадают с нашей котировкой');
      if (!offer.roles.carrier) throw new AoxError('forbidden', 'нужна служба доставки');
      checkParcel(offer);
      const fee = checkArbiter(offer, { arbiters: opts.arbiters, require_arbiter: opts.require_arbiter ?? false });
      checkPlan(t, qt, opts, fee, checkInsurance(offer, fee));
    },

    escrow(u) {
      const c = u.change;
      // оплата заблокирована и в сделке есть арбитр — вносим залог-гарантию (размер — плата арбитру)
      if (c.kind === 'opened') void depositBond(node, u, 'seller', opts.log);
      if (c.kind === 'opened') opts.log?.(`оплата по ${u.escrow.id} заблокирована (${u.escrow.locked} ${u.escrow.currency}) — можно собирать`);
      if (c.kind === 'fact' && c.fact.role === 'buyer') opts.log?.(`покупатель: ${c.fact.event}`);
      if (c.kind === 'payout' && c.to === node.did) opts.log?.(`выплачено нам: ${c.amount}`);
    },

    async concluded(a) {
      const t = a.offer.terms as Body;
      for (const q of a.offer.quotes) if (q.issuer === node.did) holds.delete((q.terms as Body).hold as string);
      const from = ((t.delivery as Body).from as Body).code as string;
      for (const it of t.items as unknown as { sku: string; quantity: number }[]) sold.set(`${it.sku}@${from}`, (sold.get(`${it.sku}@${from}`) ?? 0) + it.quantity);
    },
  };
}

/** Залог стороны: залог-гарантия (плата арбитру) и выплаты из её залога (например, страховой взнос). Без арбитра — не нужен. */
export async function depositBond(node: Node, u: EscrowUpdate, role: string, log?: (s: string) => void) {
  const d = node.deals().deal(u.escrow.id);
  const plan = (d?.agreement.offer.terms as { payment?: EscrowPlan } | null)?.payment;
  const fee = plan ? depositFor(plan, role) : 0;
  if (!fee || u.escrow.deposits.some(x => x.role === role)) return;
  try { await node.deposit(u.escrow.id, fee, role); log?.(`залог-гарантия внесён: ${fee}`); }
  catch (e) { log?.(`не удалось внести залог-гарантию: ${(e as Error).message}`); }
}

/** Оплата: доверенный леджер и план ровно по профилю, с нашей суммой. */
function checkPlan(t: Body, qt: Body, opts: ShopOptions, arbiterFee: number | null, insurance: Insurance | null) {
  const plan = t.payment as unknown as EscrowPlan;
  if (!plan || !opts.ledgers.includes(plan.ledger)) throw new AoxError('forbidden', 'оплата должна идти через доверенный леджер');
  const goods = qt.goods_max_total as unknown as Money, delivery = (t.delivery as Body).price as unknown as Money;
  const expect = commercePlan({ ledger: plan.ledger, ledger_url: plan.ledger_url ?? '', currency: goods.currency, goods_max: goods.amount, delivery: delivery.amount, arbiter_fee: arbiterFee, insurance, policy: opts.policy ?? DEFAULT_POLICY });
  if (!samePlan(plan, expect)) throw new AoxError('forbidden', 'план оплаты не соответствует профилю commerce/v0');
}

if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, ledger: { type: 'string', multiple: true }, accreditor: { type: 'string', multiple: true }, insurer: { type: 'string' } } });
  if (!o.ledger?.length || !o.accreditor?.length) { console.error('нужны --ledger <did> и --accreditor <did>=<url> (доверенные)'); process.exit(2); }
  const { TrustFeed } = await import('aox-core');
  const { followAccreditedArbiters } = await import('../commerce.ts');
  const __node = await Node.open(o.data ?? 'data/shop');
  const node = __node;
  // арбитры — все, кого сейчас аккредитовали доверенные аккредиторы (подписка на их журналы)
  const accreditors = Object.fromEntries(o.accreditor.map(a => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]));
  const feed = new TrustFeed(node.keys, accreditors as Record<Did, string>);
  await feed.start();
  const arbiters: Did[] = [];
  followAccreditedArbiters(feed, arbiters);
  const s = startServer(node, Number(o.port ?? 7400), o.host ?? '127.0.0.1', { behavior: shopBehavior(node, { ledgers: o.ledger as Did[], arbiters, log: console.log,
    // страховка груза: --insurer <did>=<url>; взнос не больше 3% и не больше 500 ₽
    ...(o.insurer?.includes('=') ? { insurance: { insurer: o.insurer.slice(0, o.insurer.indexOf('=')) as Did, url: o.insurer.slice(o.insurer.indexOf('=') + 1), premium_cap: { bp: 300, max: 50_000 } } } : {}) }) });
  console.log(`магазин ${node.did} принимает котировки и предложения на http://${s.hostname}:${s.port}`);
}
