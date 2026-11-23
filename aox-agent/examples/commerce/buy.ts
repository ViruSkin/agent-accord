// Пример: покупка с доставкой (профиль commerce/v0).
// Три шага, которые можно вызывать по отдельности (так делает шлюз для внешних ИИ-агентов):
//   quotePurchase  — котировка магазина и лучшая доставка до зоны покупателя;
//   executePurchase — соглашение на троих (адрес запечатан для перевозчика) и блокировка оплаты;
//   buy            — всё сразу: поиск, выбор самого дешёвого варианта с доставкой, покупка.
import { seal, distanceM, pickArbiter, commonArbiters, withinCap, type Did, type Json, type Quote, type ArbiterFeeCap } from 'aox-core';
import { Agent, type QueryTemplate, type Hit } from '../../src/index.ts';
import { commercePlan, type PlanPolicy } from './plan.ts';

export const PROFILE = 'commerce/v0';
type Geo = { lat_e6: number; lon_e6: number };
type Money = { amount: number; currency: string };
type Body = Record<string, Json>;

export interface PurchaseQuote {
  seller: { did: Did; url: string; quote: Quote };
  carrier: { did: Did; url: string; quote: Quote };
  /** Арбитр, выбранный жребием из общих для всех сторон, и его котировка (плата). null — сделка без арбитра. */
  arbiter: { did: Did; url: string; quote: Quote } | null;
  /** Наш список доверенных арбитров — попадает в условия, чтобы стороны могли проверить жребий. */
  arbiterPool: Did[];
  /** Котировки всех общих арбитров — попадают в условия, чтобы стороны могли повторить отсев по плате. */
  arbiterQuotes: Quote[];
  /** Наш потолок платы арбитру. */
  arbiterFeeCap: ArbiterFeeCap;
  /** Страховщик груза, которого назвал магазин, и его котировка. Покупатель за страховку не платит. null — без страховки. */
  insurance: { did: Did; url: string; quote: Quote } | null;
  /** Для показа человеку: что, сколько, откуда, доставка, итог. */
  summary: { title: string; sku: string; quantity: number; ship_from: string; goods_max: Money; delivery: Money; total_max: Money; eta_hours: number; reserved_until: string; arbiter: Did | null; arbiter_fee: Money | null; insured: { insurer: Did; coverage: Money } | null };
}

const variantPrice = (h: Hit, i: number) => ((h.record.body as Body).variants as unknown as { price: Money }[])[i]!.price.amount;

/** Котировка магазина по выбранной позиции и лучшая доставка до зоны покупателя. Ошибка — если магазин отказал или доставки нет. */
export interface ArbiterChoice {
  /** Арбитры, которым доверяет покупатель, с адресами. */
  trusted: { did: Did; url: string }[];
  /** Без арбитра не покупать. */
  require?: boolean;
  /** Сколько покупатель готов платить арбитру, если проиграет спор. По умолчанию — 5% и не больше 1000 ₽. */
  fee_cap?: ArbiterFeeCap;
}

export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 500, max: 100_000 };

export async function quotePurchase(agent: Agent, input: { hit: Hit; variant: number; quantity: number; zone: Geo; schema: string; arbiters: ArbiterChoice; service?: 'standard' | 'express'; carrierRadiusM?: number; log?: (s: string) => void }): Promise<PurchaseQuote> {
  const log = input.log ?? (() => {});
  const { hit } = input;
  if (!hit.url) throw new Error('у магазина неизвестен адрес');
  const lb = hit.record.body as Body;
  const variant = (lb.variants as unknown as { sku: string }[])[input.variant];
  if (!variant) throw new Error('нет такого варианта');
  const sq = await agent.deals.requestQuote(hit.author, hit.url, { items: [{ product_code: lb.product_code as string, sku: variant.sku, quantity: input.quantity }] });
  const st = sq.terms as Body;
  const from = st.ship_from as Body;
  // посылку посчитал магазин: ищем только тех перевозчиков, кто может её везти (вес, габарит, хрупкое, хранение)
  const parcel = st.parcel as unknown as { weight_g: number; max_side_mm: number; fragile: boolean; storage: string };
  const filters = [
    { path: 'max_weight_g', op: 'range' as const, min: parcel.weight_g },
    { path: 'max_side_mm', op: 'range' as const, min: parcel.max_side_mm },
    ...(parcel.fragile ? [{ path: 'fragile', op: 'eq' as const, value: true }] : []),
    ...(parcel.storage !== 'ambient' ? [{ path: 'storage', op: 'eq' as const, value: parcel.storage }] : []),
  ];
  const { hits: carriers } = await agent.searchEverywhere({ schema: input.schema, type: 'commerce.carrier', filters, near: { ...(from.geo as unknown as Geo), radius_m: input.carrierRadiusM ?? 50_000 } });
  const quotes: { c: Hit; q: Quote }[] = [];
  for (const c of carriers) {
    const z = (c.record.body as Body).zone as unknown as { center: Geo; radius_m: number };
    if (!c.url || distanceM(z.center, input.zone) > z.radius_m) continue;
    try { quotes.push({ c, q: await agent.deals.requestQuote(c.author, c.url, { from: from.geo as Json, to: input.zone as unknown as Json, service: input.service ?? 'standard', parcel: st.parcel! }) }); }
    catch (e) { log(`перевозчик ${c.author.slice(0, 20)}… отказал: ${(e as Error).message}`); }
  }
  if (!quotes.length) throw new Error(`нет доставки из «${from.name}» до зоны покупателя для такой посылки (${parcel.weight_g / 1000} кг${parcel.storage !== 'ambient' ? ', ' + parcel.storage : ''}${parcel.fragile ? ', хрупкое' : ''})`);
  quotes.sort((a, b) => ((a.q.terms as Body).price as unknown as Money).amount - ((b.q.terms as Body).price as unknown as Money).amount);
  const { c, q: cq } = quotes[0]!;
  const ct = cq.terms as Body;
  const goods = st.goods_max_total as unknown as Money, delivery = ct.price as unknown as Money;
  if (goods.currency !== delivery.currency) throw new Error('разные валюты у магазина и доставки');
  // арбитр: общие для покупателя, магазина и доставки → чья плата укладывается в потолки всех → жребий
  const mine = input.arbiters.trusted.map(a => a.did);
  const myCap = input.arbiters.fee_cap ?? DEFAULT_FEE_CAP;
  const total = goods.amount + delivery.amount;
  const pool = commonArbiters((st.arbiters ?? []) as Did[], (ct.arbiters ?? []) as Did[], mine);
  const arbiterQuotes: Quote[] = [];
  for (const d of pool) {
    const a = input.arbiters.trusted.find(x => x.did === d)!;
    arbiterQuotes.push(await agent.deals.requestQuote(a.did, a.url, { profile: PROFILE, total: { amount: total, currency: goods.currency } }));
  }
  const fee = (q: Quote) => ((q.terms as Body).fee as unknown as Money).amount;
  const caps = [st.arbiter_fee_cap ?? DEFAULT_FEE_CAP, ct.arbiter_fee_cap ?? DEFAULT_FEE_CAP, myCap] as unknown as ArbiterFeeCap[];
  const eligible = arbiterQuotes.filter(q => caps.every(c => withinCap(fee(q), total, c))).map(q => q.issuer);
  const pick = pickArbiter(eligible, `${sq.id}|${cq.id}`);
  let arbiter: PurchaseQuote['arbiter'] = null;
  if (pick) {
    const a = input.arbiters.trusted.find(x => x.did === pick)!;
    arbiter = { did: a.did, url: a.url, quote: arbiterQuotes.find(q => q.issuer === pick)! };
    log(`арбитр по жребию: общих ${pool.length}, по плате подходят ${eligible.length}; плата ${fee(arbiter.quote) / 100} ${goods.currency}`);
  } else if (input.arbiters.require || st.require_arbiter || ct.require_arbiter) {
    throw new Error(pool.length ? 'у общих арбитров плата выше потолка, а без арбитра сделка невозможна' : 'нет общего арбитра, а без арбитра сделка невозможна');
  }
  const arbiterFee = arbiter ? (arbiter.quote.terms as Body).fee as unknown as Money : null;
  if (arbiterFee && arbiterFee.currency !== goods.currency) throw new Error('у арбитра другая валюта');
  // страховка груза: страховщика назвал магазин; возможна только при арбитре — возмещение по его решению
  const choice = st.insurance as unknown as { insurer: Did; url: string; premium_cap: ArbiterFeeCap } | undefined;
  let insurance: PurchaseQuote['insurance'] = null;
  if (choice && arbiter) {
    const iq = await agent.deals.requestQuote(choice.insurer, choice.url, { profile: PROFILE, coverage: goods as unknown as Json, insured: hit.author });
    const prem = ((iq.terms as Body).premium as unknown as Money).amount;
    if (!withinCap(prem, goods.amount, choice.premium_cap)) throw new Error('взнос страховщику выше потолка магазина');
    insurance = { did: choice.insurer, url: choice.url, quote: iq };
    log(`груз застрахован магазином: покрытие ${goods.amount / 100} ${goods.currency}`);
  }
  return {
    seller: { did: hit.author, url: hit.url, quote: sq },
    carrier: { did: c.author, url: c.url!, quote: cq },
    arbiter, arbiterPool: mine, arbiterQuotes, arbiterFeeCap: myCap, insurance,
    summary: { title: String(lb.title), sku: variant.sku, quantity: input.quantity, ship_from: String(from.name), goods_max: goods, delivery,
      total_max: { amount: goods.amount + delivery.amount, currency: goods.currency }, eta_hours: ct.eta_hours as number, reserved_until: String(st.reserved_until),
      arbiter: arbiter?.did ?? null, arbiter_fee: arbiterFee, insured: insurance ? { insurer: insurance.did, coverage: goods } : null },
  };
}

/** Соглашение на троих по котировкам и блокировка оплаты. Точный адрес видит только перевозчик. */
export async function executePurchase(agent: Agent, pq: PurchaseQuote, input: { address: Body; zone: Geo; ledger: { did: Did; url: string }; policy?: PlanPolicy; fund?: boolean; log?: (s: string) => void }) {
  const log = input.log ?? (() => {});
  const st = pq.seller.quote.terms as Body, ct = pq.carrier.quote.terms as Body;
  const terms: Body = {
    seller_quote: pq.seller.quote.id, carrier_quote: pq.carrier.quote.id,
    items: st.items!,
    goods_max_total: st.goods_max_total!,
    delivery: { from: st.ship_from!, to_zone: input.zone as unknown as Json, price: ct.price!, eta_hours: ct.eta_hours!, service: ct.service! },
    total_max: pq.summary.total_max as unknown as Json,
    address: (await seal(input.address, [pq.carrier.did])) as unknown as Json,
    arbiter_pool: pq.arbiterPool as unknown as Json,
    arbiter_quotes: pq.arbiterQuotes as unknown as Json,
    arbiter_fee_cap: pq.arbiterFeeCap as unknown as Json,
    ...(pq.arbiter ? { arbiter_url: pq.arbiter.url } : {}),
    payment: commercePlan({ ledger: input.ledger.did, ledger_url: input.ledger.url, currency: pq.summary.goods_max.currency, goods_max: pq.summary.goods_max.amount, delivery: pq.summary.delivery.amount, arbiter_fee: pq.summary.arbiter_fee?.amount ?? null,
      insurance: pq.insurance ? { premium: ((pq.insurance.quote.terms as Body).premium as unknown as Money).amount, coverage: pq.summary.goods_max.amount } : null, ...(input.policy ? { policy: input.policy } : {}) }) as unknown as Json,
  };
  const roles: Record<string, Did> = { buyer: agent.did, seller: pq.seller.did, carrier: pq.carrier.did, ...(pq.arbiter ? { arbiter: pq.arbiter.did } : {}), ...(pq.insurance ? { insurer: pq.insurance.did } : {}) };
  const r = await agent.deals.propose({ profile: PROFILE, roles, terms, quotes: [pq.seller.quote, pq.carrier.quote, ...(pq.arbiter ? [pq.arbiter.quote] : []), ...(pq.insurance ? [pq.insurance.quote] : [])],
    urls: { [pq.seller.did]: pq.seller.url, [pq.carrier.did]: pq.carrier.url, ...(pq.arbiter ? { [pq.arbiter.did]: pq.arbiter.url } : {}), ...(pq.insurance ? { [pq.insurance.did]: pq.insurance.url } : {}) } });
  if (!r.ok) return { ok: false as const, refusals: r.refusals };
  log(`соглашение заключено: ${r.id}`);
  if (input.fund === false) return { ok: true as const, agreementId: r.id };
  const e = await agent.deals.fund(r.id);
  log(`оплата заблокирована: ${e.locked / 100} ${e.currency}`);
  return { ok: true as const, agreementId: r.id, escrow: { state: e.state, locked: e.locked } };
}

export interface BuyInput {
  query: QueryTemplate;
  quantity: number;
  zone: Geo;
  address: Body;
  ledger: { did: Did; url: string };
  /** Арбитры, которым доверяет покупатель; конкретный выбирается жребием из общих со сторонами. */
  arbiters: ArbiterChoice;
  policy?: PlanPolicy;
  fund?: boolean;
  carrierRadiusM?: number;
  service?: 'standard' | 'express';
  log?: (s: string) => void;
}

export interface BuyResult { ok: boolean; agreementId?: string; summary: Body; refusals?: { party: Did; reason: string }[]; escrow?: { state: string; locked: number } }

/** Всё сразу: поиск у всех индексаторов, по цене — первый вариант, куда есть доставка; соглашение и оплата. */
export async function buy(agent: Agent, input: BuyInput): Promise<BuyResult> {
  const log = input.log ?? (() => {});
  const { hits } = await agent.searchEverywhere({ ...input.query, group: 'variant' });
  const options = hits.filter(h => h.url && h.variants.length === 1);
  if (!options.length) throw new Error('ничего не найдено');
  options.sort((a, b) => variantPrice(a, a.variants[0]!) - variantPrice(b, b.variants[0]!));
  log(`найдено вариантов: ${options.length}`);
  let pq: PurchaseQuote | null = null;
  for (const hit of options) {
    const title = (hit.record.body as Body).title;
    try { pq = await quotePurchase(agent, { hit, variant: hit.variants[0]!, quantity: input.quantity, zone: input.zone, schema: input.query.schema, arbiters: input.arbiters,
      ...(input.service ? { service: input.service } : {}), ...(input.carrierRadiusM ? { carrierRadiusM: input.carrierRadiusM } : {}), log }); break; }
    catch (e) { log(`${title} у ${hit.author.slice(0, 20)}…: ${(e as Error).message} — пробую следующий`); }
  }
  if (!pq) throw new Error('нет варианта с доставкой до вашей зоны');
  const s = pq.summary;
  log(`выбрано: ${s.title} (${s.sku}); товар до ${s.goods_max.amount / 100} ₽ из «${s.ship_from}», резерв до ${s.reserved_until}; доставка ${s.delivery.amount / 100} ₽, около ${s.eta_hours} ч`);
  const summary: Body = { item: s.title, sku: s.sku, quantity: s.quantity, goods_max_total: s.goods_max as unknown as Json, delivery: s.delivery as unknown as Json, total_max: s.total_max as unknown as Json, eta_hours: s.eta_hours, arbiter: s.arbiter, arbiter_fee: s.arbiter_fee as unknown as Json, insured: s.insured as unknown as Json };
  const r = await executePurchase(agent, pq, { address: input.address, zone: input.zone, ledger: input.ledger, ...(input.policy ? { policy: input.policy } : {}), ...(input.fund === false ? { fund: false } : {}), log });
  if (!r.ok) return { ok: false, summary, refusals: r.refusals };
  return { ok: true, agreementId: r.agreementId, summary, ...(r.escrow ? { escrow: r.escrow } : {}) };
}

if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { readFileSync } = await import('node:fs');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, query: { type: 'string' }, quantity: { type: 'string' }, order: { type: 'string' }, ledger: { type: 'string' }, arbiter: { type: 'string' } } });
  if (!o.ledger?.includes('=') || !o.arbiter?.includes('=')) { console.error('нужны --ledger <did>=<url> и --arbiter <did>=<url>'); process.exit(2); }
  const arb = { did: o.arbiter.slice(0, o.arbiter.indexOf('=')) as Did, url: o.arbiter.slice(o.arbiter.indexOf('=') + 1) };
  const [ldid, lurl] = [o.ledger.slice(0, o.ledger.indexOf('=')), o.ledger.slice(o.ledger.indexOf('=') + 1)];
  const order = JSON.parse(readFileSync(o.order ?? new URL('./order.json', import.meta.url).pathname, 'utf8')) as { zone: Geo; address: Body };
  const agent = await Agent.open(o.data ?? 'data/me');
  const query = JSON.parse(readFileSync(o.query ?? new URL('../queries/paint-large.json', import.meta.url).pathname, 'utf8')) as QueryTemplate;
  const r = await buy(agent, { query, quantity: Number(o.quantity ?? 1), zone: order.zone, address: order.address, ledger: { did: ldid as Did, url: lurl }, arbiters: { trusted: [arb] }, log: console.log });
  console.log(r.ok ? `соглашение заключено: ${r.agreementId}` : `соглашения нет: ${JSON.stringify(r.refusals)}`);
  console.log(JSON.stringify(r.summary, null, 2));
}
