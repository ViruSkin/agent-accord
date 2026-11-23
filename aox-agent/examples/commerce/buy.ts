// Пример: покупка с доставкой — поиск, выбор, котировки магазина и доставки, соглашение на троих.
// Профиль commerce/v0. Выбор здесь простой (самое дешёвое); в настоящем агенте выбирает «мозг» вместе с человеком.
import { seal, distanceM, type Did, type Json, type Quote } from 'aox-core';
import { Agent, type QueryTemplate, type Hit } from '../../src/index.ts';
import { commercePlan, type PlanPolicy } from './plan.ts';

export const PROFILE = 'commerce/v0';
type Geo = { lat_e6: number; lon_e6: number };
type Money = { amount: number; currency: string };
type Body = Record<string, Json>;

export interface BuyInput {
  query: QueryTemplate;           // что искать
  quantity: number;               // сколько (для весового — в граммах)
  zone: Geo;                      // примерная точка покупателя — её видят индексатор и служба доставки
  address: Body;                  // точный адрес — только перевозчику, в запечатанном виде
  carrierRadiusM?: number;
  service?: 'standard' | 'express';
  /** Через какой леджер платить. */
  ledger: { did: Did; url: string };
  policy?: PlanPolicy;
  /** Сразу заблокировать оплату после заключения (по умолчанию да). */
  fund?: boolean;
  log?: (s: string) => void;
}

export interface BuyResult { ok: boolean; agreementId?: string; summary: Body; refusals?: { party: Did; reason: string }[]; escrow?: { state: string; locked: number } }

const variantPrice = (h: Hit, i: number) => ((h.record.body as Body).variants as unknown as { price: Money }[])[i]!.price.amount;

export async function buy(agent: Agent, input: BuyInput): Promise<BuyResult> {
  const log = input.log ?? (() => {});
  // 1. поиск у всех индексаторов, по вариантам
  const { hits } = await agent.searchEverywhere({ ...input.query, group: 'variant' });
  const options = hits.filter(h => h.url && h.variants.length === 1);
  if (!options.length) throw new Error('ничего не найдено');
  options.sort((a, b) => variantPrice(a, a.variants[0]!) - variantPrice(b, b.variants[0]!));
  log(`найдено вариантов: ${options.length}`);

  // 2–3. по порядку цены: котировка магазина, затем доставка до зоны покупателя. Нет доставки — следующий вариант.
  let chosen: { pick: Hit; sq: Quote; carrier: Hit; cq: Quote } | null = null;
  for (const pick of options) {
    const lb = pick.record.body as Body;
    const variant = (lb.variants as unknown as { sku: string }[])[pick.variants[0]!]!;
    let sq: Quote;
    try { sq = await agent.deals.requestQuote(pick.author, pick.url!, { items: [{ product_code: lb.product_code as string, sku: variant.sku, quantity: input.quantity }] }); }
    catch (e) { log(`${lb.title} у ${pick.author.slice(0, 20)}…: магазин отказал — ${(e as Error).message}`); continue; }
    const from = (sq.terms as Body).ship_from as Body;
    const { hits: carriers } = await agent.searchEverywhere({ schema: input.query.schema, type: 'commerce.carrier', near: { ...(from.geo as unknown as Geo), radius_m: input.carrierRadiusM ?? 50_000 } });
    const quotes: { c: Hit; q: Quote }[] = [];
    for (const c of carriers) {
      const z = (c.record.body as Body).zone as unknown as { center: Geo; radius_m: number };
      if (!c.url || distanceM(z.center, input.zone) > z.radius_m) continue;
      try { quotes.push({ c, q: await agent.deals.requestQuote(c.author, c.url, { from: from.geo as Json, to: input.zone as unknown as Json, service: input.service ?? 'standard' }) }); }
      catch (e) { log(`перевозчик ${c.author.slice(0, 20)}… отказал: ${(e as Error).message}`); }
    }
    if (!quotes.length) { log(`${lb.title} у ${pick.author.slice(0, 20)}…: нет доставки из «${from.name}» до вашей зоны — пробую следующий`); continue; }
    quotes.sort((a, b) => ((a.q.terms as Body).price as unknown as Money).amount - ((b.q.terms as Body).price as unknown as Money).amount);
    chosen = { pick, sq, carrier: quotes[0]!.c, cq: quotes[0]!.q };
    break;
  }
  if (!chosen) throw new Error('нет варианта с доставкой до вашей зоны');
  const { pick, sq, carrier, cq } = chosen;
  const lb = pick.record.body as Body;
  const variant = (lb.variants as unknown as { sku: string }[])[pick.variants[0]!]!;
  const st = sq.terms as Body, ct = cq.terms as Body;
  const from = st.ship_from as Body;
  log(`выбрано: ${lb.title} (${variant.sku}); товар до ${(st.goods_max_total as unknown as Money).amount / 100} ₽ из «${from.name}», резерв до ${st.reserved_until}; доставка ${(ct.price as unknown as Money).amount / 100} ₽, около ${ct.eta_hours} ч`);

  // 4. соглашение на троих. Адрес запечатан для перевозчика.
  const goodsMax = st.goods_max_total as unknown as Money, dprice = ct.price as unknown as Money;
  if (goodsMax.currency !== dprice.currency) throw new Error('разные валюты у магазина и доставки');
  const terms: Body = {
    seller_quote: sq.id, carrier_quote: cq.id,
    items: st.items!,
    goods_max_total: st.goods_max_total!,
    delivery: { from: from, to_zone: input.zone as unknown as Json, price: ct.price!, eta_hours: ct.eta_hours!, service: ct.service! },
    total_max: { amount: goodsMax.amount + dprice.amount, currency: goodsMax.currency },
    address: (await seal(input.address, [carrier.author])) as unknown as Json,
    payment: commercePlan({ ledger: input.ledger.did, ledger_url: input.ledger.url, currency: goodsMax.currency, goods_max: goodsMax.amount, delivery: dprice.amount, ...(input.policy ? { policy: input.policy } : {}) }) as unknown as Json,
  };
  const r = await agent.deals.propose({ profile: PROFILE, roles: { buyer: agent.did, seller: pick.author, carrier: carrier.author }, terms, quotes: [sq, cq],
    urls: { [pick.author]: pick.url!, [carrier.author]: carrier.url! } });
  const summary: Body = { item: lb.title!, sku: variant.sku, quantity: input.quantity, goods_max_total: goodsMax as unknown as Json, delivery: dprice as unknown as Json, total_max: terms.total_max!, eta_hours: ct.eta_hours! };
  if (!r.ok) return { ok: false, summary, refusals: r.refusals };
  log(`соглашение заключено: ${r.id}`);
  if (input.fund === false) return { ok: true, agreementId: r.id, summary };
  // 5. блокировка оплаты в эскроу
  const e = await agent.deals.fund(r.id);
  log(`оплата заблокирована: ${e.locked / 100} ${e.currency}`);
  return { ok: true, agreementId: r.id, summary, escrow: { state: e.state, locked: e.locked } };
}

if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { readFileSync } = await import('node:fs');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, query: { type: 'string' }, quantity: { type: 'string' }, order: { type: 'string' }, ledger: { type: 'string' } } });
  if (!o.ledger?.includes('=')) { console.error('нужен --ledger <did>=<url>'); process.exit(2); }
  const [ldid, lurl] = [o.ledger.slice(0, o.ledger.indexOf('=')), o.ledger.slice(o.ledger.indexOf('=') + 1)];
  const order = JSON.parse(readFileSync(o.order ?? new URL('./order.json', import.meta.url).pathname, 'utf8')) as { zone: Geo; address: Body };
  const agent = await Agent.open(o.data ?? 'data/me');
  const query = JSON.parse(readFileSync(o.query ?? new URL('../queries/paint-large.json', import.meta.url).pathname, 'utf8')) as QueryTemplate;
  const r = await buy(agent, { query, quantity: Number(o.quantity ?? 1), zone: order.zone, address: order.address, ledger: { did: ldid as Did, url: lurl }, log: console.log });
  console.log(r.ok ? `соглашение заключено: ${r.agreementId}` : `соглашения нет: ${JSON.stringify(r.refusals)}`);
  console.log(JSON.stringify(r.summary, null, 2));
}
