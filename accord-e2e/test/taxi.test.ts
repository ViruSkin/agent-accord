// Сквозные сценарии сферы «такси» (ADR 0012, профиль taxi/v0): живое присутствие машин, заказ по тарифу и торгом,
// проверка машины и смены водителя, оплата и залоги в закрытом эскроу, подача, посадка по QR пассажира, высадка;
// опоздание, неявка, оспоренная подача; репутация по якорю — новый did машины не обнуляет историю.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { signMeeting, subscribeStream, tariffFee, proximityPair, type HashId } from '../../accord-core/src/index.ts';
import type { Party, DealEvent } from '../../accord-chain/src/index.ts';
import type { Agent } from '../../accord-agent/src/index.ts';
import type { Car } from '../../accord-node/examples/taxi/car-service.ts';
import { feesOf } from '../../accord-node/examples/taxi/profile.ts';
import { orderRide, quoteRide, bookRide, carReputation, driverReputation, disputeRide, trackCar, checkFare, type RideBid, type RideOrder } from '../../accord-agent/examples/taxi/ride.ts';
import { startTaxiWorld, CUR, TAXI_ARBITER_TARIFF, type TaxiWorld } from '../src/taxi-world.ts';
import { Gateway, startGateway, HitBook } from '../../accord-gateway/src/index.ts';
import { taxiTools } from '../../accord-gateway/examples/taxi/ride.ts';

const policy = { grace_ms: 1500, free_wait_ms: 1500, confirm_ms: 1500 };
let w: TaxiWorld;
let me: Agent;
let cheap: Car, comfort: Car, far: Car;
const home = { lat_e6: 55_750_000, lon_e6: 37_610_000 }, office = { lat_e6: 55_790_000, lon_e6: 37_650_000 };
const route = { distance_m: 5_000, duration_s: 900 };
const fast = { speed_mps: 1_000, min_eta_s: 20 };

const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });
const closed = (p: Party, id: string) => p.deal(id)?.closed ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'closed');
const bal = (p: Party) => p.wallet.balance(CUR);
async function balanceIs(p: Party, v: number, ms = 120_000) { await Promise.race([p.wallet.waitUntil(() => bal(p) === v), new Promise(r => setTimeout(r, ms))]); expect(bal(p)).toBe(v); }
const quiet = () => Promise.all([me.party!, cheap.node.party!, comfort.node.party!].map(p => p.idle()));

/** Заказ и ответы: ждём ответов от n машин (событиями, без таймера). */
async function bids(o: Partial<RideOrder>, n: number, agent = me): Promise<{ list: RideBid[]; close(): void; cars: number }> {
  const list: RideBid[] = [];
  let done!: () => void;
  const enough = new Promise<void>(r => { done = r; });
  const ord = orderRide(agent, { indexer: { did: w.indexer.did, url: w.indexerUrl }, pickup: home, dropoff: office, route, mode: 'tariff', ...o }, b => { list.push(b); if (list.length >= n) done(); });
  const { cars } = await ord.ready;
  if (n > 0) await enough;
  return { list, close: ord.close, cars };
}
const byCar = (l: RideBid[], c: Car) => l.find(b => b.car === c.did)!;

beforeAll(async () => {
  w = await startTaxiWorld({ dir: new URL('../.test-data/taxi/', import.meta.url).pathname, policy });
  cheap = await w.addCar('cheap', { at: { lat_e6: 55_752_000, lon_e6: 37_612_000 }, vin: 'XTA00000000000001', plate: 'А001АА77', driver: { document: '7700000001' },
    opts: { tariff: { base: 5_000, per_km: 1_500, min: 10_000, currency: CUR }, class: 'standard', seats: 4, ...fast } });
  comfort = await w.addCar('comfort', { at: { lat_e6: 55_758_000, lon_e6: 37_618_000 }, vin: 'XTA00000000000002', plate: 'В002ВВ77', driver: { document: '7700000002' },
    opts: { tariff: { base: 10_000, per_km: 2_000, min: 15_000, currency: CUR }, class: 'standard', seats: 4, bid_floor_bp: 8_000, ...fast } });
  far = await w.addCar('far', { at: { lat_e6: 55_900_000, lon_e6: 37_900_000 }, vin: 'XTA00000000000003', plate: 'Е003ЕЕ77', driver: { document: '7700000003' },
    opts: { tariff: { base: 1_000, per_km: 500, min: 2_000, currency: CUR }, class: 'standard', seats: 4, ...fast } });
  me = await w.addPassenger('passenger', 1_000_000);
}, 180_000);
afterAll(() => w?.stop());

/** Посадка по ближнему каналу: машина вызывает телефон пассажира, пассажир подтверждает (ADR 0026). */
async function boardNear(car: Car, passenger: Agent, id: HashId) {
  const [carEnd, phone] = proximityPair();
  const [r] = await Promise.all([car.board(id, carEnd), passenger.answerMeeting(phone, req => req.escrow === id && req.peerRole === 'car')]);
  return r;
}

describe('1. присутствие', () => {
  test('заказ получают только свободные машины рядом; по тарифу каждая называет свою цену; дальняя не отвечает', async () => {
    const r = await bids({}, 2);
    r.close();
    expect(r.cars).toBe(2);
    expect(r.list.map(b => b.car).sort()).toEqual([cheap.did, comfort.did].sort());
    expect(byCar(r.list, cheap).price.amount).toBe(5_000 + 7_500);
    expect(byCar(r.list, comfort).price.amount).toBe(10_000 + 10_000);
    expect(r.list.some(b => b.car === far.did)).toBe(false);
  });

  test('машина ушла с линии (закрыла соединение) — её нет в поиске сразу', async () => {
    comfort.goOffline();
    await new Promise<void>(res => { const t = () => (w.indexer.cars.has(comfort.did) ? setTimeout(t, 20) : res()); t(); });
    const r = await bids({}, 1);
    r.close();
    expect(r.cars).toBe(1);
    expect(r.list.map(b => b.car)).toEqual([cheap.did]);
    await comfort.goOnline({ did: w.indexer.did, url: w.indexerUrl });
  });
});

describe('2. поездка', () => {
  test('по тарифу: проверка машины и смены, оплата, подача, посадка по QR, высадка — машина получила ровно цену', async () => {
    await quiet();
    const r = await bids({}, 2);
    r.close();
    const b = byCar(r.list, cheap);
    const checked = await quoteRide(me, b);
    expect(checked.vehicle.plate).toBe('А001АА77');
    expect(typeof checked.driver_anchor).toBe('string');
    expect(JSON.stringify(checked.terms.shift)).not.toContain('7700000001');      // номера документа водителя нет нигде
    const p0 = bal(me.party!), c0 = bal(cheap.node.party!);
    const id = await bookRide(me, checked, { chain: w.chain, pickup: home, dropoff: office, route, policy });
    // машина видит точный адрес подачи; индексатор такси видел только клетку
    await when(cheap.node.party!, e => e.escrow === id && e.kind === 'deposit');   // залог неустойки машины
    await cheap.arrived(id);
    expect((await boardNear(cheap, me, id)).ok).toBe(true);
    await cheap.dropped(id);
    const c = closed(me.party!, id);
    await me.deals.fact(id, 'ok');
    await c;
    await balanceIs(cheap.node.party!, c0 + b.price.amount);
    await balanceIs(me.party!, p0 - b.price.amount);
  });

  test('торг: пассажир называет цену — одна машина соглашается, другая называет свою', async () => {
    await quiet();
    const r = await bids({ mode: 'bid', offer: { amount: 15_000, currency: CUR } }, 2);
    r.close();
    expect(byCar(r.list, cheap).price.amount).toBe(15_000);     // 150 ₽ выше её тарифа — согласна
    expect(byCar(r.list, comfort).price.amount).toBe(20_000);   // ниже 80% её тарифа — называет свой
  });

  test('посадку не подделать: QR, подписанный не пассажиром, сеть не принимает', async () => {
    await quiet();
    const r = await bids({}, 2);
    r.close();
    const checked = await quoteRide(me, byCar(r.list, cheap));
    const id = await bookRide(me, checked, { chain: w.chain, pickup: home, dropoff: office, route, policy });
    await when(cheap.node.party!, e => e.escrow === id && e.kind === 'deposit');
    await cheap.arrived(id);
    const forged = signMeeting(cheap.node.party!.keyFor(id), { role: 'passenger', escrow: id });
    const res = await cheap.met(id, forged);
    expect(res.ok).toBe(false);
    // настоящая посадка и завершение
    expect((await boardNear(cheap, me, id)).ok).toBe(true);
    await cheap.dropped(id);
    const c = closed(me.party!, id);
    await me.deals.fact(id, 'ok');
    await c;
  });
});

describe('3. сроки и залоги', () => {
  let late: Car;
  beforeAll(async () => {
    // обещает подачу через 3 секунды («я рядом») и не приезжает
    late = await w.addCar('late', { at: { lat_e6: 55_751_000, lon_e6: 37_611_000 }, vin: 'XTA00000000000004', plate: 'К004КК77', driver: { document: '7700000004' },
      opts: { tariff: { base: 5_000, per_km: 1_000, min: 8_000, currency: CUR }, class: 'standard', seats: 4, speed_mps: 1_000, min_eta_s: 3 } });
  });
  const book = async (car: Car) => {
    await quiet();
    const r = await bids({}, 3);
    r.close();
    const b = byCar(r.list, car);
    const id = await bookRide(me, await quoteRide(me, b), { chain: w.chain, pickup: home, dropoff: office, route, policy });
    return { id, price: b.price.amount };
  };

  test('не подал к сроку: пассажиру всё назад и неустойка из залога машины', async () => {
    await quiet(); await late.node.party!.idle();
    const p0 = bal(me.party!), l0 = bal(late.node.party!);
    const { id, price } = await book(late);
    await closed(me.party!, id);                                  // к сроку подачи — разовый триггер сети, никто ничего не делал
    await balanceIs(me.party!, p0 + feesOf(price).late_fee);
    await balanceIs(late.node.party!, l0 - feesOf(price).late_fee);
  });

  test('неявка: машина подала вовремя, подачу не оспорили, пассажир не вышел — плата за неявку из залога пассажира', async () => {
    await quiet();
    const p0 = bal(me.party!), c0 = bal(cheap.node.party!);
    const { id, price } = await book(cheap);
    await cheap.arrived(id);                                      // залог неявки пассажир внёс при брони
    await closed(me.party!, id);
    await balanceIs(cheap.node.party!, c0 + feesOf(price).no_show_fee);
    await balanceIs(me.party!, p0 - feesOf(price).no_show_fee);
  });

  test('«подал», а машины нет: пассажир оспорил — всем всё назад, без сборов', async () => {
    await quiet();
    const p0 = bal(me.party!), c0 = bal(cheap.node.party!);
    const { id } = await book(cheap);
    const arrived = when(me.party!, e => e.escrow === id && e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'arrived');
    await cheap.arrived(id);
    await arrived;                                                // пассажир узнаёт о «подал» сразу и смотрит: машины нет
    const c = closed(me.party!, id);
    await me.deals.fact(id, 'not_here');
    await c;
    await balanceIs(me.party!, p0);
    await balanceIs(cheap.node.party!, c0);
  });

  test('отмена до подачи — бесплатно', async () => {
    await quiet();
    const p0 = bal(me.party!);
    const { id } = await book(cheap);
    const c = closed(me.party!, id);
    await me.deals.fact(id, 'cancel');
    await c;
    await balanceIs(me.party!, p0);
  });
});

describe('4. допуск', () => {
  test('смена без медосмотра — пассажир не едет; беспилотник едет без смены', async () => {
    const nomed = await w.addCar('nomed', { at: { lat_e6: 55_753_000, lon_e6: 37_613_000 }, vin: 'XTA00000000000005', plate: 'М005ММ77', driver: { document: '7700000005', medical: false },
      opts: { tariff: { base: 5_000, per_km: 1_000, min: 8_000, currency: CUR }, class: 'robot', seats: 4, ...fast } });
    const robot = await w.addCar('robot', { at: { lat_e6: 55_753_500, lon_e6: 37_613_500 }, vin: 'XTA00000000000006', plate: 'Р006РР77', autonomous: true, driver: null,
      opts: { tariff: { base: 5_000, per_km: 1_000, min: 8_000, currency: CUR }, class: 'robot', seats: 4, ...fast } });
    const r = await bids({ class: 'robot' }, 2);
    r.close();
    await expect(quoteRide(me, byCar(r.list, nomed))).rejects.toThrow(/медосмотр/);
    const ok = await quoteRide(me, byCar(r.list, robot));
    expect(ok.vehicle.autonomous).toBe(true);
    expect(ok.driver_anchor).toBeNull();
    nomed.goOffline(); robot.goOffline();
  });
});

describe('5. репутация по якорю', () => {
  test('новый did той же машины не обнуляет историю: отзывы находятся по VIN, связь проверяет сам агент', async () => {
    await quiet();
    const r = await bids({}, 3);
    r.close();
    const checked = await quoteRide(me, byCar(r.list, cheap));
    const id = await bookRide(me, checked, { chain: w.chain, pickup: home, dropoff: office, route, policy });
    await when(cheap.node.party!, e => e.escrow === id && e.kind === 'deposit');
    await cheap.arrived(id);
    await boardNear(cheap, me, id);
    await cheap.dropped(id);
    const c = closed(me.party!, id);
    await me.deals.fact(id, 'ok');
    await c;
    const rv = await me.review({ agreement: id, role: 'car', rating: 2, text: 'грубил, курил в салоне' });
    expect(rv.sent).toEqual([w.indexer.did]);

    // та же машина (тот же VIN) заводит новый did и выходит на линию с чистого листа
    cheap.goOffline();
    const reborn = await w.addCar('cheap-reborn', { at: { lat_e6: 55_752_000, lon_e6: 37_612_000 }, vin: 'XTA00000000000001', plate: 'А001АА77', driver: { document: '7700000001' },
      opts: { tariff: { base: 5_000, per_km: 1_500, min: 10_000, currency: CUR }, class: 'standard', seats: 4, ...fast } });
    expect(reborn.did).not.toBe(cheap.did);
    const r2 = await bids({}, 3);
    r2.close();
    const again = await quoteRide(me, byCar(r2.list, reborn));
    expect(again.car_anchor).toBe(checked.car_anchor);
    expect(again.driver_anchor).toBe(checked.driver_anchor);       // и водитель тот же — по документу, не по ключу
    const rep = await carReputation(me, again, w.trustedChains);
    expect(rep.reviewed_deals).toBe(1);
    expect(rep.rating).toBe(2);
    reborn.goOffline();
  });
});

describe('6. ИИ через шлюз', () => {
  test('ИИ заказывает и выбирает, человек подтверждает оплату и показывает код встречи — ИИ кода не видит', async () => {
    const gw = await Gateway.init(w.dir + 'gateway');
    await gw.agent.applyCredential(w.registry.did, w.registryUrl, { name: 'Человек со шлюзом', document: { country: 'RU', number: 'pass-gw' } });
    await gw.agent.awaitCredential();
    gw.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);
    await gw.agent.addIndexer(w.indexer.did, w.indexerUrl);
    const srv = await startGateway(gw, { port: 0, chain: w.chain });
    try {
      await w.mint(gw.agent.payTo(), 500_000);
      await gw.agent.party!.wallet.waitBalance(CUR, 500_000);
      const tools = taxiTools({ chain: w.chain, indexer: { did: w.indexer.did, url: w.indexerUrl }, policy })(gw, new HitBook());
      const tool = (name: string) => tools.find(t => t.name === name)!;
      const outputs: string[] = [];
      const run = async (name: string, args: Record<string, unknown>) => { const r = await tool(name).run(args); outputs.push(JSON.stringify(r)); return r as Record<string, any>; };
      let seq = gw.lastSeq();
      const next = async (pred: (e: { kind: string; data: any }) => boolean) => { for (;;) { const e = await gw.nextEvent(seq); seq = e.seq; outputs.push(JSON.stringify(e)); if (pred(e as never)) return e as { kind: string; data: any }; } };

      const ord = await run('taxi_order', { pickup: home, dropoff: office, mode: 'tariff' });
      expect(ord.cars_nearby).toBeGreaterThanOrEqual(1);
      let bid: { data: any };
      do bid = await next(e => e.kind === 'taxi.bid'); while (bid.data.car !== comfort.did);
      const book = await run('taxi_book', { bid: bid.data.bid });
      expect(book.status).toBe('ждёт подтверждения человека');
      await gw.decide(book.confirmation, true);                    // человек на своей странице
      const done = await next(e => e.kind === 'action.done' || e.kind === 'action.failed');
      if (done.kind !== 'action.done') throw new Error(`действие не выполнено: ${JSON.stringify(done.data)}`);
      const id = done.data.result.agreement as HashId;
      await when(comfort.node.party!, e => e.escrow === id && e.kind === 'deposit');
      await comfort.arrived(id);
      await next(e => e.kind === 'escrow.fact' && e.data.agreement === id && e.data.change.event === 'arrived');
      // посадка по ближнему каналу: подтверждает человек на своей странице, ИИ видит только запрос
      const [carEnd, phone] = proximityPair();
      const answered = gw.answerMeeting(phone);
      const boarded = comfort.board(id, carEnd);
      const ask = await next(e => e.kind === 'confirmation.requested' && String(e.data.title).startsWith('Встреча'));
      await gw.decide(ask.data.id as string, true);
      expect((await answered)?.peer).toBe(comfort.node.party!.keyFor(id).did);
      expect((await boarded).ok).toBe(true);
      expect(outputs.some(s => s.includes('accordmeet:'))).toBe(false);
      await comfort.dropped(id);
      const ok = await run('taxi_report', { agreement: id, event: 'ok' });
      const c = closed(gw.agent.party!, id);
      await gw.decide(ok.confirmation, true);
      await c;
    } finally { srv.stop(true); }
  });
});

describe('7. арбитр — суд по спорам о поездках', () => {
  test('спор после поездки: залоги сторон, решение со скрытыми суммами, проигравший платит арбитру', async () => {
    await quiet();
    const r = await bids({}, 2);
    r.close();
    const car = comfort, b = byCar(r.list, comfort);
    const checked = await quoteRide(me, b, w.arbiters);
    expect(checked.arbiter?.did).toBe(w.arbiter.a.did);
    const fee = checked.arbiter!.fee;
    expect(fee).toBe(tariffFee(TAXI_ARBITER_TARIFF, b.price.amount)!);   // корзина цены поездки
    const p0 = bal(me.party!), c0 = bal(car.node.party!), a0 = bal(w.arbiter.a.node.party!);
    const id = await bookRide(me, checked, { chain: w.chain, pickup: home, dropoff: office, route, policy });
    await when(car.node.party!, e => e.escrow === id && e.kind === 'deposit' && e.change.role === 'car');   // неустойка и гарантия платы арбитру
    await car.arrived(id);
    await boardNear(car, me, id);
    await car.dropped(id);
    expect((await disputeRide(me, id, 'повёз длинной дорогой, вышло вдвое дольше')).status).toBe('open');
    const c = closed(me.party!, id);
    const half = Math.round(b.price.amount / 2);
    expect((await w.arbiter.a.rule(id, { amounts: { car: half }, forfeit: ['car'], reason: 'маршрут удлинён без согласия пассажира' })).ok).toBe(true);
    await c;
    await balanceIs(w.arbiter.a.node.party!, a0 + fee);              // плата — из гарантии машины
    await balanceIs(car.node.party!, c0 + half - fee);
    await balanceIs(me.party!, p0 - half);                           // половина назад, залог пассажира вернулся
  });
});

describe('8. где машина', () => {
  test('после брони пассажир видит машину потоком от неё самой; посторонний — нет', async () => {
    await quiet();
    const r = await bids({}, 2);
    r.close();
    const car = comfort, b = byCar(r.list, comfort);
    const id = await bookRide(me, await quoteRide(me, b), { chain: w.chain, pickup: home, dropoff: office, route, policy });
    const seen: { lat_e6: number }[] = [];
    let moved!: () => void;
    const got = new Promise<void>(res => { moved = res; });
    const t = trackCar(me, id, g => { seen.push(g); if (g.lat_e6 === 55_750_500) moved(); });
    await t.ready;
    expect(seen[0]!.lat_e6).toBe(car.position.lat_e6);              // сразу — где машина сейчас
    await car.moveTo({ lat_e6: 55_750_500, lon_e6: 37_610_500 });
    await got;                                                       // пришло в момент движения
    t.close();
    const stranger = await w.addPassenger('stranger', 10_000);
    // посторонний подписывается на машину напрямую — машина отказывает: это не его поездка
    const carUrl = (me.deals.agreement(id)!.offer.terms as { car_url: string }).car_url;
    const bad = subscribeStream(carUrl, stranger.keys, car.did, 'taxi.track', { agreement: id }, { onEvent: () => {} });
    await expect(bad.ready).rejects.toThrow(/не ваша поездка/);
    bad.close();
    const c = closed(me.party!, id);
    await me.deals.fact(id, 'cancel');
    await c;
  });
});

describe('9. репутация водителя', () => {
  test('водитель пересел на другую машину — его история с ним: по якорю документа, не по машине', async () => {
    // тот же водитель (документ 7700000001), что получил отзыв «2» в сценарии 5, — на новой машине с другим VIN
    const moved = await w.addCar('moved', { at: { lat_e6: 55_752_500, lon_e6: 37_612_500 }, vin: 'XTA00000000000099', plate: 'Х099ХХ77', driver: { document: '7700000001' },
      opts: { tariff: { base: 5_000, per_km: 1_500, min: 10_000, currency: CUR }, class: 'van', seats: 7, ...fast } });
    const r = await bids({ class: 'van', seats: 6 }, 1);
    r.close();
    const checked = await quoteRide(me, byCar(r.list, moved));
    expect((await carReputation(me, checked, w.trustedChains)).reviewed_deals).toBe(0);   // машина новая
    const rep = (await driverReputation(me, checked, w.trustedChains))!;
    expect(rep.reviewed_deals).toBe(1);                                                   // а водитель — нет
    expect(rep.rating).toBe(2);
    moved.goOffline();
  });
});

describe('10. платное ожидание, счётчик, предзаказ', () => {
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
  const tariff = { base: 5_000, per_km: 1_500, min: 10_000, currency: CUR };
  const near = (n: number) => ({ lat_e6: 55_751_000 + n * 300, lon_e6: 37_611_000 + n * 300 });
  const dropped = (id: HashId) => when(me.party!, e => e.escrow === id && e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'dropped');
  /** Высадка, проверка счёта, «ok» и закрытие; возвращает итог проверки. */
  async function finish(car: Car, id: HashId, checked: Awaited<ReturnType<typeof quoteRide>>, track?: { lat_e6: number; lon_e6: number }[]) {
    const d = dropped(id);
    expect((await car.dropped(id)).ok).toBe(true);
    await d; await me.party!.idle();
    return checkFare(me, id, checked, { policy, ...(track ? { track } : {}) });
  }

  test('пассажир вышел позже бесплатного ожидания: заблокирован потолок, машине — цена плюс ожидание, остаток вернулся', async () => {
    const waiter = await w.addCar('waiter', { at: near(1), vin: 'XTA00000000000007', plate: 'Т007ТТ77', driver: { document: '7700000007' },
      opts: { tariff, class: 'comfort', seats: 4, ...fast, paid_wait: { step_ms: 1_000, per_step: 1_000, max_ms: 6_000 } } });
    await quiet();
    const p0 = bal(me.party!), c0 = bal(waiter.node.party!);
    const r = await bids({ class: 'comfort' }, 1);
    r.close();
    const checked = await quoteRide(me, r.list[0]!);
    const price = checked.fare.price.amount;
    expect(checked.fare.cap).toBe(price + 6_000);
    const id = await bookRide(me, checked, { chain: w.chain, pickup: home, dropoff: office, route, policy });
    expect((await waiter.arrived(id)).ok).toBe(true);
    await sleep(3_500);                                               // бесплатно — 1,5 с, дальше платно; неявки ещё нет
    expect((await boardNear(waiter, me, id)).ok).toBe(true);
    const c = await finish(waiter, id, checked);
    expect(c.ok).toBe(true);
    expect(c.expected).toBeGreaterThanOrEqual(price + 2_000);
    const cl = closed(me.party!, id);
    await me.deals.fact(id, 'ok');
    await cl;
    await balanceIs(waiter.node.party!, c0 + c.expected);
    await balanceIs(me.party!, p0 - c.expected);
  });

  const meterRide = async (car: Car, cls: string) => {
    await quiet();
    const r = await bids({ class: cls, mode: 'meter' }, 1);
    r.close();
    const checked = await quoteRide(me, r.list[0]!);
    expect(checked.terms.meter).toBe(true);
    expect(checked.fare.cap).toBe(Math.ceil(12_500 * 1.5));             // оценка по маршруту 5 км, блокируется с запасом
    const id = await bookRide(me, checked, { chain: w.chain, pickup: home, dropoff: office, route, policy });
    await car.moveTo(home);
    expect((await car.arrived(id)).ok).toBe(true);
    expect((await boardNear(car, me, id)).ok).toBe(true);
    const via = { lat_e6: 55_790_000, lon_e6: 37_610_000 };            // объезд: длиннее, чем думали
    await car.moveTo(via); await car.moveTo(office);
    return { id, checked, track: [home, via, office] };               // трек телефона пассажира
  };

  test('по счётчику: объезд длиннее оценки — машине тариф за фактический пробег, сверка по треку телефона', async () => {
    const meter = await w.addCar('meter', { at: near(2), vin: 'XTA00000000000008', plate: 'С008СС77', driver: { document: '7700000008' }, opts: { tariff, class: 'business', seats: 4, ...fast } });
    const p0 = bal(me.party!), c0 = bal(meter.node.party!);
    const { id, checked, track } = await meterRide(meter, 'business');
    const c = await finish(meter, id, checked, track);
    expect(c.ok).toBe(true);
    expect(c.fare).toBe(c.expected);
    expect(c.expected).toBeGreaterThan(12_500);
    const cl = closed(me.party!, id);
    await me.deals.fact(id, 'ok');
    await cl;
    await balanceIs(meter.node.party!, c0 + c.expected);
    await balanceIs(me.party!, p0 - c.expected);
  });

  test('счётчик накручен на 30% — агент не подтверждает: счёт больше его пробега', async () => {
    const greedy = await w.addCar('greedy', { at: near(3), vin: 'XTA00000000000009', plate: 'У009УУ77', driver: { document: '7700000009' }, opts: { tariff, class: 'premium', seats: 4, ...fast, meter_bias_bp: 13_000 } });
    const { id, checked, track } = await meterRide(greedy, 'premium');
    const c = await finish(greedy, id, checked, track);
    expect(c.ok).toBe(false);
    expect(c.fare!).toBeGreaterThan(c.expected);
  });

  test('предзаказ: машина свободна до «пора ехать» (разовый триггер), не берёт заказ, который помешает, подаёт к сроку', async () => {
    const pre = await w.addCar('pre', { at: near(4), vin: 'XTA00000000000010', plate: 'Х010ХХ77', driver: { document: '7700000010' }, opts: { tariff, class: 'minivan', seats: 6, ...fast, preorder_lead_ms: 3_000 } });
    await quiet();
    const p0 = bal(me.party!), c0 = bal(pre.node.party!);
    const at = new Date(Date.now() + 20_000);                    // запас: под нагрузкой бронь идёт дольше 6 с
    const r = await bids({ class: 'minivan', at }, 1);
    r.close();
    expect(r.list[0]!.eta_s).toBeGreaterThanOrEqual(7);
    const checked = await quoteRide(me, r.list[0]!);
    expect(checked.terms.at).toBe(at.toISOString());
    const id = await bookRide(me, checked, { chain: w.chain, pickup: home, dropoff: office, route, policy });
    expect(pre.status).toBe('free');
    const now = await bids({ class: 'minivan' }, 0);                  // сейчас поездка на 15 минут — не успеет к предзаказу
    await sleep(500);
    now.close();
    expect(now.cars).toBeGreaterThanOrEqual(1);
    expect(now.list.length).toBe(0);
    await sleep(at.getTime() - 3_000 - Date.now() + 300);
    expect(pre.status).toBe('busy');
    await sleep(at.getTime() - Date.now());
    expect((await pre.arrived(id)).ok).toBe(true);
    expect((await boardNear(pre, me, id)).ok).toBe(true);
    const cl = closed(me.party!, id);
    expect((await pre.dropped(id)).ok).toBe(true);
    await me.deals.fact(id, 'ok');
    await cl;
    await balanceIs(pre.node.party!, c0 + checked.fare.price.amount);
    await balanceIs(me.party!, p0 - checked.fare.price.amount);
  });
});
