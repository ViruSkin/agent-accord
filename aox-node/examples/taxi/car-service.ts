// Пример узла такси — машина (ADR 0012, профиль taxi/v0). Держит присутствие у индексатора такси по сокету,
// отвечает на заказы рядом (тариф или торг), выдаёт котировку со сменой водителя и паспортом машины,
// соглашается только по плану профиля, вносит залог неустойки, сообщает «подал», «посадка» (с QR пассажира), «высадил».
import {
  seal, unseal, subscribeStream, request, createEnvelope, HttpChannel, AoxError, meetingFromQr, selectDisclosures, distanceM,
  type Did, type Json, type Offer, type StreamSubscription, type HashId,
} from 'aox-core';
import type { DealEvent } from '../../../aox-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PAYOUT, DEFAULT_POLICY, PROFILE, feesOf, cellOf, taxiPlan, samePlan, type TaxiPolicy, type Shift, type Geo, type Money, type BundleT, type CarQuoteTerms, type TaxiPayment } from './profile.ts';

export interface Tariff { base: number; per_km: number; min: number; currency: string }
export interface CarOptions {
  chains: Did[];
  tariff: Tariff;
  class: string;
  seats: number;
  policy?: TaxiPolicy;
  /** Торг: цену пассажира машина принимает, если она не ниже этой доли своего тарифа (базисные пункты), иначе называет свою. */
  bid_floor_bp?: number;
  /** Скорость подачи для времени подачи, м/с. */
  speed_mps?: number;
  /** Сдвиг к обещанному времени подачи, с: машина может обещать честно или «я рядом» (для сценариев). */
  eta_bias_s?: number;
  /** Не меньше стольких секунд до подачи (по умолчанию 60). */
  min_eta_s?: number;
  log?: (s: string) => void;
}

/** Что машина раскрывает о себе в котировке: из паспорта vehicle. */
export const VEHICLE_CLAIMS = ['vehicle', 'plate', 'model', 'color', 'taxi_permit', 'inspection_until', 'anchor', 'autonomous'];

interface Bid { passenger: Did; price: Money; eta_s: number; distance_m: number; request: string }

export class Car {
  position: Geo;
  status: 'free' | 'busy' = 'free';
  shift: Shift | null = null;
  private bids = new Map<string, Bid>();
  private presence: StreamSubscription | null = null;
  private indexer: { did: Did; url: string } | null = null;

  constructor(readonly node: Node, readonly opts: CarOptions, start: Geo) { this.position = start; }
  get did(): Did { return this.node.did; }
  private log(s: string) { this.opts.log?.(s); }

  /** Цена по тарифу за расстояние маршрута. */
  priceFor(distance_m: number): number { const t = this.opts.tariff; return Math.max(t.min, t.base + Math.round(t.per_km * distance_m / 1000)); }

  /** Паспорт машины с раскрытыми утверждениями — для индексатора и котировок. */
  vehicle(): BundleT {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new Error('у машины нет паспорта');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, VEHICLE_CLAIMS) };
  }

  /** Водитель заступил на смену (или беспилотник: смены нет). */
  setShift(s: Shift | null) { this.shift = s; }

  /** Выйти на линию: постоянное соединение с индексатором такси. Закрылось — машины нет в поиске. */
  async goOnline(indexer: { did: Did; url: string }): Promise<void> {
    this.indexer = indexer;
    const url = this.node.config().public_url;
    if (!url) throw new Error('не задан public_url машины');
    const sub = subscribeStream(indexer.url, this.node.keys, indexer.did, 'taxi.presence',
      { url, cell: cellOf(this.position), status: this.status, class: this.opts.class, seats: this.opts.seats, vehicle: this.vehicle() as unknown as Json },
      { onEvent: env => { if (env.type === 'taxi.order') void this.onOrder(env.body as Record<string, Json>).catch(e => this.log(`заказ: ${(e as Error).message}`)); } });
    this.presence = sub;
    await sub.ready;
  }
  goOffline() { this.presence?.close(); this.presence = null; }

  private async update(body: Record<string, Json>) {
    if (!this.indexer || !this.presence) return;
    await request(new HttpChannel(this.indexer.url), this.node.keys, createEnvelope(this.node.keys, { to: this.indexer.did, type: 'taxi.presence.update', body }), 'taxi.ok');
  }
  /** Машина переехала: индексатору — только если сменилась клетка (по событию, без таймеров). */
  async moveTo(g: Geo) { const was = cellOf(this.position); this.position = g; if (cellOf(g) !== was) await this.update({ cell: cellOf(g) }); }
  async setStatus(s: 'free' | 'busy') { this.status = s; await this.update({ status: s }); }

  /** Заказ рядом: цена по тарифу или ответ на цену пассажира, время подачи — от своего места до точки подачи. */
  private async onOrder(o: Record<string, Json>) {
    if (this.status !== 'free' || !this.indexer) return;
    const route = o.route as { distance_m: number }, pickup = o.pickup as unknown as Geo;
    const tariffPrice = this.priceFor(route.distance_m);
    let price = tariffPrice;
    if (o.mode === 'bid') {
      const offer = (o.offer as unknown as Money).amount;
      price = offer * 10_000 >= tariffPrice * (this.opts.bid_floor_bp ?? 8_000) ? offer : tariffPrice;
    }
    const eta_s = Math.max(this.opts.min_eta_s ?? 60, Math.round(distanceM(this.position, pickup) / (this.opts.speed_mps ?? 8)) + (this.opts.eta_bias_s ?? 0));
    const passenger = o.passenger as Did, id = o.id as string;
    const money: Money = { amount: price, currency: this.opts.tariff.currency };
    this.bids.set(id, { passenger, price: money, eta_s, distance_m: route.distance_m, request: id });
    const bid = createEnvelope(this.node.keys, { to: passenger, type: 'taxi.bid', ttlMs: 5 * 60_000, body: {
      request: id, eta_s, distance_m: route.distance_m, class: this.opts.class,
      fare: await seal({ price: money } as unknown as Json, [passenger, this.did]) as unknown as Json } });
    await request(new HttpChannel(this.indexer.url), this.node.keys, createEnvelope(this.node.keys, { to: this.indexer.did, type: 'taxi.bid', body: { request: id, bid: bid as unknown as Json } }), 'taxi.ok');
    this.log(`ответ на заказ ${id.slice(0, 12)}…: ${price / 100} ${money.currency}, подача ${Math.round(eta_s / 60)} мин`);
  }

  behavior(): DealBehavior {
    const policy = this.opts.policy ?? DEFAULT_POLICY;
    return {
      // котировка — только на свой же ответ этому пассажиру
      quote: async req => {
        const b = (req.body ?? {}) as { request?: unknown };
        const bid = typeof b.request === 'string' ? this.bids.get(b.request) : undefined;
        if (!bid || bid.passenger !== req.from) throw new AoxError('forbidden', 'мы на этот заказ вам не отвечали');
        if (this.status !== 'free') throw new AoxError('conflict', 'машина уже занята');
        const terms: CarQuoteTerms = {
          request: bid.request, eta_s: bid.eta_s, distance_m: bid.distance_m,
          fare: await seal({ price: bid.price } as unknown as Json, [req.from, this.did]) as unknown as Json,
          vehicle: this.vehicle(), shift: this.shift,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo(),
        };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 5 * 60_000 };
      },
      accept: async (offer: Offer, ctx) => {
        if (!ctx.roles.includes('car') || ctx.roles.length !== 1) throw new AoxError('forbidden', 'мы в поездке только машина');
        if (Object.keys(offer.roles).sort().join(',') !== 'car,passenger') throw new AoxError('forbidden', 'в поездке роли passenger и car');
        const q = ctx.myQuotes[0];
        if (!q) throw new AoxError('forbidden', 'в предложении нет нашей котировки');
        const qt = q.terms as unknown as CarQuoteTerms;
        const p = (offer.terms as { payment?: TaxiPayment } | null)?.payment;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AoxError('forbidden', 'оплата — через доверенную сеть AOX');
        if (p.currency !== this.opts.tariff.currency) throw new AoxError('forbidden', 'не наша валюта');
        if (!samePlan(p.plan, taxiPlan({ eta_s: qt.eta_s, policy }))) throw new AoxError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
        if (p.keys?.car !== qt.deal_key || JSON.stringify(p.pay_to?.car) !== JSON.stringify(qt.pay_to) || !p.keys?.passenger || !p.pay_to?.passenger) throw new AoxError('forbidden', 'ключи и адреса — из котировки');
        if (this.status !== 'free') throw new AoxError('conflict', 'машина уже занята');
      },
      concluded: async a => {
        const q = a.offer.quotes.find(x => x.issuer === this.did);
        const bid = q ? this.bids.get((q.terms as unknown as CarQuoteTerms).request) : undefined;
        if (!bid) return;
        await this.setStatus('busy');
        this.log('заказ принят: едем к пассажиру');
      },
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        if (!d) return;
        const p = (d.agreement.offer.terms as unknown as { payment: TaxiPayment }).payment;
        const q = d.agreement.offer.quotes.find(x => x.issuer === this.did);
        const fare = q ? (await unseal((q.terms as unknown as CarQuoteTerms).fare as never, this.node.keys).catch(() => null)) as { price: Money } | null : null;
        if (e.kind === 'line' && e.line?.payout === PAYOUT.fare && e.line.opening?.recipient.owner === this.node.payTo().owner) {
          // проезд заблокирован для нас ровно на цену котировки — тогда вносим залог неустойки и едем
          if (!fare || e.line.opening.cap !== fare.price.amount) { this.log(`строка проезда по ${e.escrow} не та — не едем`); return; }
          const r = await this.node.deposit(e.escrow as HashId, 'car', p.currency, [{ payout: PAYOUT.late, cap: feesOf(fare.price.amount).late_fee, to: p.pay_to.passenger! }]).catch(err => ({ ok: false, error: (err as Error).message }));
          this.log(r.ok ? `оплата по ${e.escrow} заблокирована, залог неустойки внесён — едем` : `залог неустойки не внесён: ${(r as { error?: string }).error}`);
        }
        if (e.kind === 'closed') { await this.setStatus('free').catch(() => {}); this.log(`поездка ${e.escrow} закрыта`); }
      },
    };
  }

  /** Подал машину. */
  arrived(id: HashId) { return this.node.fact(id, 'arrived'); }
  /** Посадка: QR-код пассажира, отсканированный у машины, — подтверждение встречи. */
  met(id: HashId, qr: string) { return this.node.fact(id, 'met', { cosign: meetingFromQr(qr) as unknown as Json }); }
  /** Высадил. */
  dropped(id: HashId) { return this.node.fact(id, 'dropped'); }
}

// ---------- служба машины ----------
// bun examples/taxi/car-service.ts --data data/car1 --port 7410 --chain <did сети>=<url> --chain-id <имя> --taxi-indexer <did>=<url>
//   --at 55750000,37610000 --tariff 5000,1500,10000 [--currency RUB --class standard --seats 4 --bid-floor 80]
// Смена водителя — файл <data>/shift.json (driver.ts shift); новый файл подхватывается сразу (по событию файловой системы).
if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { existsSync, readFileSync, watch } = await import('node:fs');
  const { join } = await import('node:path');
  const { Node, startServer } = await import('../../src/index.ts');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' },
    'taxi-indexer': { type: 'string' }, at: { type: 'string' }, tariff: { type: 'string' }, currency: { type: 'string' }, class: { type: 'string' }, seats: { type: 'string' }, 'bid-floor': { type: 'string' } } });
  if (!o.chain?.includes('=') || !o['chain-id'] || !o['taxi-indexer']?.includes('=') || !o.at || !o.tariff) { console.error('нужны --chain, --chain-id, --taxi-indexer <did>=<url>, --at lat_e6,lon_e6, --tariff base,per_km,min'); process.exit(2); }
  const dir = o.data ?? 'data/car';
  const node = await Node.open(dir);
  const [lat, lon] = o.at.split(',').map(Number), [base, per_km, min] = o.tariff.split(',').map(Number);
  const chainDid = o.chain.slice(0, o.chain.indexOf('=')) as Did;
  const car = new Car(node, { chains: [chainDid], tariff: { base: base!, per_km: per_km!, min: min!, currency: o.currency ?? 'RUB' }, class: o.class ?? 'standard', seats: Number(o.seats ?? 4),
    bid_floor_bp: Number(o['bid-floor'] ?? 80) * 100, log: s => console.log(`${new Date().toISOString()}  ${s}`) }, { lat_e6: lat!, lon_e6: lon! });
  await node.connectChain({ url: o.chain.slice(o.chain.indexOf('=') + 1), chain: o['chain-id'] });
  const shiftFile = join(dir, 'shift.json');
  const loadShift = () => { if (existsSync(shiftFile)) { car.setShift(JSON.parse(readFileSync(shiftFile, 'utf8')) as Shift); console.log(`смена водителя до ${car.shift!.until}`); } };
  loadShift();
  watch(dir, (_e, f) => { if (f === 'shift.json') loadShift(); });
  const s = startServer(node, Number(o.port ?? 7410), o.host ?? '127.0.0.1', { behavior: car.behavior() });
  node.onEscrow(e => console.log(`${new Date().toISOString()}  ${e.escrow}  ${e.kind === 'fact' ? 'факт «' + String((e.change.fact as { event?: string } | null)?.event) + '»' : e.kind}`));
  const ti = o['taxi-indexer'];
  await car.goOnline({ did: ti.slice(0, ti.indexOf('=')) as Did, url: ti.slice(ti.indexOf('=') + 1) });
  console.log(`машина ${node.did} (${String(car.vehicle().disclosures.find(d => d.name === 'plate')?.value)}) на линии, узел http://${s.hostname}:${s.port}`);
}
