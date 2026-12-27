// Поездка на такси у агента пассажира (профиль taxi/v0, ADR 0012): заказ индексатору такси, ответы машин
// потоком, проверка машины и смены водителя, бронь с оплатой и залогом неявки, посадка по ближнему каналу, репутация по якорю.
import {
  arbiterQuoteFee, seal, unseal, subscribeStream, verifyEnvelope, request, createEnvelope, HttpChannel, verifyReview, computeReputation, commonArbiters, openDispute,
  MT_INDEXER_REVIEWS, MT_INDEXER_REVIEW_LIST,
  type Did, type Json, type Quote, type HashId, type TrustedChain, type Reputation, type SignedRecord, type StreamSubscription, type ArbiterFeeCap,
} from 'accord-core';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, PAYOUT, DEFAULT_POLICY, DEFAULT_FEE_CAP, feesOf, roughOf, taxiPlan, checkShift, checkVehicle, drawArbiter, arbiterSeed, tariffPrice, waitCap, waitCharge, fareCap, odometer, METER_CAP_BP, METER_TOLERANCE_BP,
  type TaxiPolicy, type Geo, type Money, type CarQuoteTerms, type FareT } from './profile.ts';

/** Арбитры, которым доверяет человек (из журналов его аккредиторов), и его потолок платы. */
export interface ArbiterChoice { trusted: { did: Did; url: string }[]; fee_cap?: ArbiterFeeCap; require?: boolean }

export interface ChainRef { did: Did; url: string; chain: string }
export interface RideOrder {
  indexer: { did: Did; url: string };
  /** Точные точки: в заказ индексатору уходят только грубые (центры клеток). */
  pickup: Geo; dropoff: Geo;
  route: { distance_m: number; duration_s: number };
  /** meter — по счётчику: машина называет оценку, платится пробег (ADR 0044). */
  mode: 'tariff' | 'bid' | 'meter';
  offer?: Money;
  class?: string; seats?: number;
  ttlMs?: number;
  /** Предзаказ: подать к этому времени. */
  at?: Date;
}
/** Ответ машины на заказ: цена открыта только нам и машине. */
export interface RideBid { request: string; car: Did; url: string; price: Money; eta_s: number; distance_m: number; fare: FareT }

/**
 * Заказ: соединение с индексатором такси. Ответы машин приходят по нему в момент ответа (onBid);
 * заказ открыт, пока открыто соединение. ready — индексатор принял заказ (сколько машин рядом).
 */
export function orderRide(agent: Agent, o: RideOrder, onBid: (b: RideBid) => void): { ready: Promise<{ id: string; cars: number }>; close(): void } {
  let resolve!: (v: { id: string; cars: number }) => void;
  const ready = new Promise<{ id: string; cars: number }>(r => { resolve = r; });
  const sub: StreamSubscription = subscribeStream(o.indexer.url, agent.keys, o.indexer.did, 'taxi.request', {
    pickup: roughOf(o.pickup) as unknown as Json, dropoff: roughOf(o.dropoff) as unknown as Json, route: o.route as unknown as Json, mode: o.mode,
    ...(o.offer ? { offer: o.offer as unknown as Json } : {}), class: o.class ?? 'standard', seats: o.seats ?? 1,
    expires_at: new Date(Date.now() + (o.ttlMs ?? 5 * 60_000)).toISOString(), ...(o.at ? { at: o.at.toISOString() } : {}),
  }, { onEvent: env => {
    if (env.type === 'taxi.ok') { resolve(env.body as { id: string; cars: number }); return; }
    if (env.type !== 'taxi.bid') return;
    const b = env.body as { bid?: unknown; url?: unknown };
    const v = verifyEnvelope(b.bid, { self: agent.did });
    if (!v.ok || v.envelope.type !== 'taxi.bid' || typeof b.url !== 'string') return;   // индексатор переслал не то — пропускаем
    const body = v.envelope.body as { request: string; eta_s: number; distance_m: number; fare: Json };
    void unseal(body.fare as never, agent.keys).then(f => onBid({ request: body.request, car: v.envelope.from, url: b.url as string, price: (f as unknown as FareT).price, eta_s: body.eta_s, distance_m: body.distance_m, fare: f as unknown as FareT })).catch(() => {});
  } });
  return { ready, close: () => sub.close() };
}

export interface CheckedRide {
  fare: FareT;
  bid: RideBid; quote: Quote; terms: CarQuoteTerms; vehicle: Record<string, Json>; car_anchor: string; driver_anchor: string | null;
  /** Арбитр поездки по жребию (или null) и всё, чем машина проверит жребий. */
  arbiter: { did: Did; url: string; quote: Quote; fee: number } | null; arbiter_pool: Did[]; arbiter_quotes: Quote[]; arbiter_fee_cap: ArbiterFeeCap;
}

/** Котировка у выбранной машины и проверка: паспорт машины, смена водителя (если не беспилотник), та же цена. */
export async function quoteRide(agent: Agent, bid: RideBid, arbiters: ArbiterChoice = { trusted: [] }): Promise<CheckedRide> {
  const quote = await agent.deals.requestQuote(bid.car, bid.url, { request: bid.request });
  const t = quote.terms as unknown as CarQuoteTerms;
  const view = (await agent.trust()).view;
  const veh = checkVehicle(t.vehicle, { car: bid.car, view });
  if (!veh.ok) throw new Error(`машина не прошла проверку: ${veh.errors.join('; ')}`);
  let driver: string | null = null;
  if (veh.claims.autonomous !== true) {
    const s = checkShift(t.shift, { car: bid.car, view });
    if (!s.ok) throw new Error(`смена водителя не прошла проверку: ${s.errors.join('; ')}`);
    driver = s.anchor;
  }
  const fare = (await unseal(t.fare as never, agent.keys)) as unknown as FareT;
  if (fare.price.amount !== bid.price.amount || fare.price.currency !== bid.price.currency || t.eta_s !== bid.eta_s) throw new Error('котировка не совпадает с ответом машины');
  // потолок блокировки пересчитываем сами: цена (по счётчику — оценка с запасом) плюс предел платного ожидания
  const cap = (t.meter ? Math.ceil(fare.price.amount * METER_CAP_BP / 10_000) : fare.price.amount) + (fare.wait ? waitCap(fare.wait) : 0);
  if (fareCap(fare) !== cap || !!fare.wait !== !!t.paid_wait_ms || (fare.wait && fare.wait.max_ms !== t.paid_wait_ms) || !!t.meter !== !!fare.tariff) throw new Error('потолок оплаты или условия ожидания не сходятся');
  if (t.meter && (fare.tariff!.currency !== fare.price.currency || tariffPrice(fare.tariff!, bid.distance_m) !== fare.price.amount)) throw new Error('оценка не по тарифу счётчика');
  // арбитр — как суд: общий для обеих сторон, плата в пределах потолков обеих, выбор — жребием
  const mine = arbiters.trusted.map(a => a.did), myCap = arbiters.fee_cap ?? DEFAULT_FEE_CAP;
  const pool = commonArbiters(t.arbiters ?? [], mine);
  const arbiter_quotes: Quote[] = [];
  for (const d of pool) {
    const a = arbiters.trusted.find(x => x.did === d)!;
    try { arbiter_quotes.push(await agent.deals.requestArbiterQuote(a.did, a.url, PROFILE, fare.price)); } catch { /* арбитр не ответил — без него */ }
  }
  const fees = new Map(arbiter_quotes.map(q => [q.issuer, arbiterQuoteFee(q)] as const));
  const { pick } = drawArbiter({ lists: [t.arbiters ?? [], mine], caps: [t.arbiter_fee_cap ?? DEFAULT_FEE_CAP, myCap], fees, seed: arbiterSeed(t.request, quote.id) });
  if (!pick && (arbiters.require || t.require_arbiter)) throw new Error('подходящего общего арбитра нет, а без него поездка невозможна');
  const arbiter = pick ? { did: pick, url: arbiters.trusted.find(x => x.did === pick)!.url, quote: arbiter_quotes.find(q => q.issuer === pick)!, fee: fees.get(pick)! } : null;
  return { fare, bid, quote, terms: t, vehicle: veh.claims, car_anchor: veh.anchor, driver_anchor: driver, arbiter, arbiter_pool: mine, arbiter_quotes, arbiter_fee_cap: myCap };
}

/** Бронь: соглашение (точные адреса — только машине), оплата проезда и залог на случай неявки. */
export async function bookRide(agent: Agent, r: CheckedRide, o: { chain: ChainRef; pickup: Geo; dropoff: Geo; route: RideOrder['route']; policy?: TaxiPolicy }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const ref = `ride:${r.quote.id}`;
  const me = agent.dealKey(ref);
  const price = r.bid.price;
  const ac = r.arbiter ? r.arbiter.quote.terms as unknown as { deal_key: Did; pay_to: CarQuoteTerms['pay_to'] } : null;
  const terms = {
    request: r.bid.request, eta_s: r.terms.eta_s, route: o.route, car_url: r.bid.url,
    arbiter_pool: r.arbiter_pool, arbiter_quotes: r.arbiter_quotes as unknown as Json, arbiter_fee_cap: r.arbiter_fee_cap as unknown as Json, ...(r.arbiter ? { arbiter_url: r.arbiter.url } : {}),
    pickup: await seal(o.pickup as unknown as Json, [r.bid.car]), dropoff: await seal(o.dropoff as unknown as Json, [r.bid.car]),
    fare: await seal({ price } as unknown as Json, [agent.did, r.bid.car]),
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: price.currency,
      plan: taxiPlan({ eta_s: r.terms.eta_s, policy: o.policy ?? DEFAULT_POLICY, arbiter: !!r.arbiter, ...(r.terms.paid_wait_ms ? { paid_wait_ms: r.terms.paid_wait_ms } : {}), ...(r.terms.meter ? { meter: true } : {}) }),
      keys: { passenger: me, car: r.terms.deal_key, ...(ac ? { arbiter: ac.deal_key } : {}) }, pay_to: { passenger: agent.payTo(), car: r.terms.pay_to, ...(ac ? { arbiter: ac.pay_to } : {}) } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { passenger: agent.did, car: r.bid.car, ...(r.arbiter ? { arbiter: r.arbiter.did } : {}) }, terms,
    quotes: [r.quote, ...(r.arbiter ? [r.arbiter.quote] : [])], urls: { [r.bid.car]: r.bid.url, ...(r.arbiter ? { [r.arbiter.did]: r.arbiter.url } : {}) } });
  if (!res.ok) throw new Error(`машина не согласилась: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: fareCap(r.fare), to: r.terms.pay_to }]);
  if (!f.ok) throw new Error(`оплата не заблокирована: ${f.error}`);
  const d = await agent.deals.deposit(res.id, [{ payout: PAYOUT.no_show, cap: feesOf(price.amount).no_show_fee, to: r.terms.pay_to }], 'passenger');
  if (!d.ok) throw new Error(`залог неявки не внесён: ${d.error}`);
  return res.id;
}

/**
 * Репутация машины по якорю (VIN): отзывы обо всех did этой машины. Индексатору агент не верит: каждый отзыв
 * связан с якорем через паспорт машины в котировке, на которую он ссылается.
 */
export async function carReputation(agent: Agent, r: CheckedRide, trustedChains: TrustedChain[]): Promise<Reputation> {
  const view = (await agent.trust()).view;
  const all = new Map<string, SignedRecord>();
  for (const ix of agent.indexers()) {
    try {
      const res = await request(new HttpChannel(ix.url), agent.keys, createEnvelope(agent.keys, { to: ix.did, type: MT_INDEXER_REVIEWS, body: { anchor: r.car_anchor } }), MT_INDEXER_REVIEW_LIST);
      for (const x of (res.body as { reviews?: SignedRecord[] }).reviews ?? []) all.set(x.sig, x);
    } catch { /* индексатор не ответил */ }
  }
  const aliases = new Set<Did>();
  for (const rec of all.values()) {
    const v = verifyReview(rec, trustedChains);
    if (!v.ok) continue;
    const link = v.body.link as unknown as Quote;
    const veh = checkVehicle((link?.terms as { vehicle?: unknown } | null)?.vehicle, { car: v.body.subject, view, now: new Date(link.issued_at) });
    if (veh.ok && veh.anchor === r.car_anchor && link.issuer === v.body.subject) aliases.add(v.body.subject);
  }
  return computeReputation(r.bid.car, [...all.values()], { trustedChains, aliases: [...aliases] });
}

/**
 * Спор по поездке — к арбитру, как в суд: факт «спор» останавливает выплату, пассажир вносит залог — плату арбитру
 * (платит проигравший; если пассажир прав, залог вернётся), заявление — арбитру. Решение придёт событием сети.
 */
export async function disputeRide(agent: Agent, id: HashId, reason: string) {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('нет такой поездки');
  const arb = a.offer.roles.arbiter;
  const t = a.offer.terms as Record<string, Json>;
  if (!arb || typeof t.arbiter_url !== 'string') throw new Error('в поездке нет арбитра');
  const q = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === arb)!;
  const fee = ((q.terms as Record<string, Json>).fee as unknown as Money).amount;
  const pay = ((t.payment as Record<string, Json>).pay_to as unknown as Record<string, CarQuoteTerms['pay_to']>);
  const f = await agent.deals.fact(id, 'disputed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'сеть не приняла спор');
  const d = await agent.deals.deposit(id, [{ payout: PAYOUT.arbiter, cap: fee, to: pay.arbiter! }], 'passenger');
  if (!d.ok) throw new Error(`залог не внесён: ${d.error}`);
  return openDispute(new HttpChannel(t.arbiter_url), agent.keys, arb, id, reason);
}

/** Где машина — потоком от самой машины, в момент движения; только пассажиру этой поездки. */
export function trackCar(agent: Agent, id: HashId, onPosition: (g: Geo) => void): { ready: Promise<void>; close(): void } {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('нет такой поездки');
  const url = (a.offer.terms as { car_url?: string }).car_url;
  if (!url) throw new Error('у поездки нет адреса машины');
  const sub = subscribeStream(url, agent.keys, a.offer.roles.car!, 'taxi.track', { agreement: id }, { onEvent: env => { if (env.type === 'taxi.position') onPosition(env.body as unknown as Geo); } });
  return { ready: sub.ready, close: () => sub.close() };
}

/**
 * Репутация водителя по его якорю (документ раз в жизни): отзывы обо всех машинах, на которых он был на смене.
 * Связь отзыва с водителем агент проверяет сам — по смене в котировке машины, на которую ссылается отзыв.
 */
export async function driverReputation(agent: Agent, r: CheckedRide, trustedChains: TrustedChain[]): Promise<Reputation | null> {
  if (!r.driver_anchor) return null;
  const view = (await agent.trust()).view;
  const all = new Map<string, SignedRecord>();
  for (const ix of agent.indexers()) {
    try {
      const res = await request(new HttpChannel(ix.url), agent.keys, createEnvelope(agent.keys, { to: ix.did, type: MT_INDEXER_REVIEWS, body: { anchor: r.driver_anchor } }), MT_INDEXER_REVIEW_LIST);
      for (const x of (res.body as { reviews?: SignedRecord[] }).reviews ?? []) all.set(x.sig, x);
    } catch { /* */ }
  }
  const mine: SignedRecord[] = [], cars = new Set<Did>();
  for (const rec of all.values()) {
    const v = verifyReview(rec, trustedChains);
    if (!v.ok) continue;
    const link = v.body.link as unknown as Quote;
    if (link?.issuer !== v.body.subject) continue;
    const s = checkShift((link.terms as { shift?: unknown } | null)?.shift, { car: v.body.subject, view, now: new Date(link.issued_at) });
    if (s.ok && s.anchor === r.driver_anchor) { mine.push(rec); cars.add(v.body.subject); }
  }
  return computeReputation(r.bid.car, mine, { trustedChains, aliases: [...cars] });
}

/**
 * Счёт за поездку (ADR 0044): сумма из «высадил» против своего расчёта. Фиксированная цена — ровно цена; по счётчику —
 * не больше 110% тарифа за пробег по точкам телефона пассажира; плюс ожидание по времени фактов «подал» и «посадка».
 * ok — подтвердить («ok»), иначе — спор.
 */
export function checkFare(agent: Agent, id: HashId, r: CheckedRide, o: { policy?: TaxiPolicy; track?: Geo[] } = {}): { ok: boolean; fare: number | null; expected: number } {
  const facts = agent.party?.deal(id)?.facts ?? [];
  const dropped = facts.find(f => f.event === 'dropped'), arrived = facts.find(f => f.event === 'arrived'), met = facts.find(f => f.event === 'met');
  const cm = (dropped?.data as { fare?: unknown } | null)?.fare;
  const fare = typeof cm === 'string' ? agent.party!.amount(cm)?.value ?? null : null;
  const wait = r.fare.wait && arrived && met ? waitCharge(r.fare.wait, (o.policy ?? DEFAULT_POLICY).free_wait_ms, arrived.at, met.at) : 0;
  if (r.terms.meter) {
    if (!o.track) throw new Error('по счётчику нужен свой трек поездки');
    const mine = tariffPrice(r.fare.tariff!, odometer(o.track));
    const expected = Math.min(fareCap(r.fare), mine + wait);
    return { ok: fare !== null && fare <= Math.min(fareCap(r.fare), Math.ceil(mine * METER_TOLERANCE_BP / 10_000) + wait), fare, expected };
  }
  const expected = r.fare.price.amount + wait;
  return { ok: fare === expected, fare, expected };
}
