// Поездка на такси у агента пассажира (профиль taxi/v0, ADR 0012): заказ индексатору такси, ответы машин
// потоком, проверка машины и смены водителя, бронь с оплатой и залогом неявки, QR-код встречи, репутация по якорю.
import {
  seal, unseal, subscribeStream, verifyEnvelope, request, createEnvelope, HttpChannel, signMeeting, meetingToQr, verifyReview, computeReputation,
  MT_INDEXER_REVIEWS, MT_INDEXER_REVIEW_LIST,
  type Did, type Json, type Quote, type HashId, type TrustedChain, type Reputation, type SignedRecord, type StreamSubscription,
} from 'aox-core';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, PAYOUT, DEFAULT_POLICY, feesOf, roughOf, taxiPlan, checkShift, checkVehicle, type TaxiPolicy, type Geo, type Money, type CarQuoteTerms } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface RideOrder {
  indexer: { did: Did; url: string };
  /** Точные точки: в заказ индексатору уходят только грубые (центры клеток). */
  pickup: Geo; dropoff: Geo;
  route: { distance_m: number; duration_s: number };
  mode: 'tariff' | 'bid';
  offer?: Money;
  class?: string; seats?: number;
  ttlMs?: number;
}
/** Ответ машины на заказ: цена открыта только нам и машине. */
export interface RideBid { request: string; car: Did; url: string; price: Money; eta_s: number; distance_m: number }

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
    expires_at: new Date(Date.now() + (o.ttlMs ?? 5 * 60_000)).toISOString(),
  }, { onEvent: env => {
    if (env.type === 'taxi.ok') { resolve(env.body as { id: string; cars: number }); return; }
    if (env.type !== 'taxi.bid') return;
    const b = env.body as { bid?: unknown; url?: unknown };
    const v = verifyEnvelope(b.bid, { self: agent.did });
    if (!v.ok || v.envelope.type !== 'taxi.bid' || typeof b.url !== 'string') return;   // индексатор переслал не то — пропускаем
    const body = v.envelope.body as { request: string; eta_s: number; distance_m: number; fare: Json };
    void unseal(body.fare as never, agent.keys).then(f => onBid({ request: body.request, car: v.envelope.from, url: b.url as string, price: (f as unknown as { price: Money }).price, eta_s: body.eta_s, distance_m: body.distance_m })).catch(() => {});
  } });
  return { ready, close: () => sub.close() };
}

export interface CheckedRide { bid: RideBid; quote: Quote; terms: CarQuoteTerms; vehicle: Record<string, Json>; car_anchor: string; driver_anchor: string | null }

/** Котировка у выбранной машины и проверка: паспорт машины, смена водителя (если не беспилотник), та же цена. */
export async function quoteRide(agent: Agent, bid: RideBid): Promise<CheckedRide> {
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
  const fare = (await unseal(t.fare as never, agent.keys)) as unknown as { price: Money };
  if (fare.price.amount !== bid.price.amount || fare.price.currency !== bid.price.currency || t.eta_s !== bid.eta_s) throw new Error('котировка не совпадает с ответом машины');
  return { bid, quote, terms: t, vehicle: veh.claims, car_anchor: veh.anchor, driver_anchor: driver };
}

/** Бронь: соглашение (точные адреса — только машине), оплата проезда и залог на случай неявки. */
export async function bookRide(agent: Agent, r: CheckedRide, o: { chain: ChainRef; pickup: Geo; dropoff: Geo; route: RideOrder['route']; policy?: TaxiPolicy }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const ref = `ride:${r.quote.id}`;
  const me = agent.dealKey(ref);
  const price = r.bid.price;
  const terms = {
    request: r.bid.request, eta_s: r.terms.eta_s, route: o.route,
    pickup: await seal(o.pickup as unknown as Json, [r.bid.car]), dropoff: await seal(o.dropoff as unknown as Json, [r.bid.car]),
    fare: await seal({ price } as unknown as Json, [agent.did, r.bid.car]),
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: price.currency,
      plan: taxiPlan({ eta_s: r.terms.eta_s, policy: o.policy ?? DEFAULT_POLICY }),
      keys: { passenger: me, car: r.terms.deal_key }, pay_to: { passenger: agent.payTo(), car: r.terms.pay_to } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { passenger: agent.did, car: r.bid.car }, terms, quotes: [r.quote], urls: { [r.bid.car]: r.bid.url } });
  if (!res.ok) throw new Error(`машина не согласилась: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: price.amount, to: r.terms.pay_to }]);
  if (!f.ok) throw new Error(`оплата не заблокирована: ${f.error}`);
  const d = await agent.deals.deposit(res.id, [{ payout: PAYOUT.no_show, cap: feesOf(price.amount).no_show_fee, to: r.terms.pay_to }], 'passenger');
  if (!d.ok) throw new Error(`залог неявки не внесён: ${d.error}`);
  return res.id;
}

/** QR-код встречи: агент показывает его человеку, человек — водителю. Подписан ключом пассажира в этой сделке. */
export function meetingQr(agent: Agent, id: HashId): string {
  if (!agent.party) throw new Error('агент не подключён к сети AOX');
  return meetingToQr(signMeeting(agent.party.keyFor(id), { role: 'passenger', escrow: id }));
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
