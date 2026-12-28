// End-to-end scenarios of the "taxi" sphere (ADR 0012, profile taxi/v0): live presence of cars, an order by tariff and by haggling,
// checking the car and the driver's shift, payment and deposits in shielded escrow, arrival, boarding by the passenger's QR, drop-off;
// being late, a no-show, a disputed arrival; reputation by anchor — a new did of a car does not reset its history.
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
/** The role's own money is in the deal: already there or as soon as it arrives. */
const deposited = (p: Party, id: string, role: string) => (p.deal(id)?.lines ?? []).some(l => l?.funder === role) ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'deposit' && e.change.role === role);
const closed = (p: Party, id: string) => p.deal(id)?.closed ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'closed');
const bal = (p: Party) => p.wallet.balance(CUR);
async function balanceIs(p: Party, v: number, ms = 120_000) { await Promise.race([p.wallet.waitUntil(() => bal(p) === v), new Promise(r => setTimeout(r, ms))]); expect(bal(p)).toBe(v); }
const quiet = () => Promise.all([me.party!, cheap.node.party!, comfort.node.party!].map(p => p.idle()));

/** An order and the answers: we wait for answers from n cars (by events, without a timer). */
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
  cheap = await w.addCar('cheap', { at: { lat_e6: 55_752_000, lon_e6: 37_612_000 }, vin: 'XTA00000000000001', plate: 'A001AA77', driver: { document: '7700000001' },
    opts: { tariff: { base: 5_000, per_km: 1_500, min: 10_000, currency: CUR }, class: 'standard', seats: 4, ...fast } });
  comfort = await w.addCar('comfort', { at: { lat_e6: 55_758_000, lon_e6: 37_618_000 }, vin: 'XTA00000000000002', plate: 'B002BB77', driver: { document: '7700000002' },
    opts: { tariff: { base: 10_000, per_km: 2_000, min: 15_000, currency: CUR }, class: 'standard', seats: 4, bid_floor_bp: 8_000, ...fast } });
  far = await w.addCar('far', { at: { lat_e6: 55_900_000, lon_e6: 37_900_000 }, vin: 'XTA00000000000003', plate: 'E003EE77', driver: { document: '7700000003' },
    opts: { tariff: { base: 1_000, per_km: 500, min: 2_000, currency: CUR }, class: 'standard', seats: 4, ...fast } });
  me = await w.addPassenger('passenger', 1_000_000);
}, 180_000);
afterAll(() => w?.stop());

/** Boarding over the near channel: the car calls the passenger's phone, the passenger confirms (ADR 0026). */
async function boardNear(car: Car, passenger: Agent, id: HashId) {
  const [carEnd, phone] = proximityPair();
  const [r] = await Promise.all([car.board(id, carEnd), passenger.answerMeeting(phone, req => req.escrow === id && req.peerRole === 'car')]);
  return r;
}

describe('1. presence', () => {
  test('only free cars nearby get the order; by tariff each names its own price; the distant one does not answer', async () => {
    const r = await bids({}, 2);
    r.close();
    expect(r.cars).toBe(2);
    expect(r.list.map(b => b.car).sort()).toEqual([cheap.did, comfort.did].sort());
    expect(byCar(r.list, cheap).price.amount).toBe(5_000 + 7_500);
    expect(byCar(r.list, comfort).price.amount).toBe(10_000 + 10_000);
    expect(r.list.some(b => b.car === far.did)).toBe(false);
  });

  test('a car went offline (closed the connection) — it is gone from the search at once', async () => {
    comfort.goOffline();
    await new Promise<void>(res => { const t = () => (w.indexer.cars.has(comfort.did) ? setTimeout(t, 20) : res()); t(); });
    const r = await bids({}, 1);
    r.close();
    expect(r.cars).toBe(1);
    expect(r.list.map(b => b.car)).toEqual([cheap.did]);
    await comfort.goOnline({ did: w.indexer.did, url: w.indexerUrl });
  });
});

describe('2. ride', () => {
  test('by tariff: checking the car and the shift, payment, arrival, boarding by QR, drop-off — the car got exactly the price', async () => {
    await quiet();
    const r = await bids({}, 2);
    r.close();
    const b = byCar(r.list, cheap);
    const checked = await quoteRide(me, b);
    expect(checked.vehicle.plate).toBe('A001AA77');
    expect(typeof checked.driver_anchor).toBe('string');
    expect(JSON.stringify(checked.terms.shift)).not.toContain('7700000001');      // the driver's document numbers are nowhere
    const p0 = bal(me.party!), c0 = bal(cheap.node.party!);
    const id = await bookRide(me, checked, { chain: w.chain, pickup: home, dropoff: office, route, policy });
    // the car sees the exact pickup address; the taxi indexer saw only the cell
    await when(cheap.node.party!, e => e.escrow === id && e.kind === 'deposit');   // the car's penalty deposit
    await cheap.arrived(id);
    expect((await boardNear(cheap, me, id)).ok).toBe(true);
    await cheap.dropped(id);
    const c = closed(me.party!, id);
    await me.deals.fact(id, 'ok');
    await c;
    await balanceIs(cheap.node.party!, c0 + b.price.amount);
    await balanceIs(me.party!, p0 - b.price.amount);
  });

  test('haggling: the passenger names a price — one car agrees, another names its own', async () => {
    await quiet();
    const r = await bids({ mode: 'bid', offer: { amount: 15_000, currency: CUR } }, 2);
    r.close();
    expect(byCar(r.list, cheap).price.amount).toBe(15_000);     // 150 ₽ is above its tariff — it agrees
    expect(byCar(r.list, comfort).price.amount).toBe(20_000);   // below 80% of its tariff — it names its own
  });

  test('boarding cannot be forged: the network does not accept a QR signed by someone other than the passenger', async () => {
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
    // the real boarding and completion
    expect((await boardNear(cheap, me, id)).ok).toBe(true);
    await cheap.dropped(id);
    const c = closed(me.party!, id);
    await me.deals.fact(id, 'ok');
    await c;
  });
});

describe('3. deadlines and deposits', () => {
  let late: Car;
  beforeAll(async () => {
    // promises to arrive in 3 seconds ("I am nearby") and does not come
    late = await w.addCar('late', { at: { lat_e6: 55_751_000, lon_e6: 37_611_000 }, vin: 'XTA00000000000004', plate: 'K004KK77', driver: { document: '7700000004' },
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

  test('did not arrive by the deadline: the passenger gets everything back plus the penalty from the car\'s deposit', async () => {
    await quiet(); await late.node.party!.idle();
    const p0 = bal(me.party!), l0 = bal(late.node.party!);
    const { id, price } = await book(late);
    await closed(me.party!, id);                                  // at the arrival deadline — a one-shot trigger of the network, nobody did anything
    await balanceIs(me.party!, p0 + feesOf(price).late_fee);
    await balanceIs(late.node.party!, l0 - feesOf(price).late_fee);
  });

  test('no-show: the car arrived on time, the arrival was not disputed, the passenger did not come out — the no-show fee from the passenger\'s deposit', async () => {
    await quiet();
    const p0 = bal(me.party!), c0 = bal(cheap.node.party!);
    const { id, price } = await book(cheap);
    await cheap.arrived(id);                                      // the passenger put up the no-show deposit when booking
    await closed(me.party!, id);
    await balanceIs(cheap.node.party!, c0 + feesOf(price).no_show_fee);
    await balanceIs(me.party!, p0 - feesOf(price).no_show_fee);
  });

  test('"arrived", but there is no car: the passenger disputed it — everyone gets everything back, without fees', async () => {
    await quiet();
    const p0 = bal(me.party!), c0 = bal(cheap.node.party!);
    const { id } = await book(cheap);
    const arrived = when(me.party!, e => e.escrow === id && e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'arrived');
    await cheap.arrived(id);
    await arrived;                                                // the passenger learns about "arrived" at once and looks: there is no car
    const c = closed(me.party!, id);
    await me.deals.fact(id, 'not_here');
    await c;
    await balanceIs(me.party!, p0);
    await balanceIs(cheap.node.party!, c0);
  });

  test('cancellation before arrival is free', async () => {
    await quiet();
    const p0 = bal(me.party!);
    const { id } = await book(cheap);
    const c = closed(me.party!, id);
    await me.deals.fact(id, 'cancel');
    await c;
    await balanceIs(me.party!, p0);
  });
});

describe('4. permits', () => {
  test('a shift without a medical check — the passenger does not ride; a self-driving car goes without a shift', async () => {
    const nomed = await w.addCar('nomed', { at: { lat_e6: 55_753_000, lon_e6: 37_613_000 }, vin: 'XTA00000000000005', plate: 'M005MM77', driver: { document: '7700000005', medical: false },
      opts: { tariff: { base: 5_000, per_km: 1_000, min: 8_000, currency: CUR }, class: 'robot', seats: 4, ...fast } });
    const robot = await w.addCar('robot', { at: { lat_e6: 55_753_500, lon_e6: 37_613_500 }, vin: 'XTA00000000000006', plate: 'P006PP77', autonomous: true, driver: null,
      opts: { tariff: { base: 5_000, per_km: 1_000, min: 8_000, currency: CUR }, class: 'robot', seats: 4, ...fast } });
    const r = await bids({ class: 'robot' }, 2);
    r.close();
    await expect(quoteRide(me, byCar(r.list, nomed))).rejects.toThrow(/medical/);
    const ok = await quoteRide(me, byCar(r.list, robot));
    expect(ok.vehicle.autonomous).toBe(true);
    expect(ok.driver_anchor).toBeNull();
    nomed.goOffline(); robot.goOffline();
  });
});

describe('5. reputation by anchor', () => {
  test('a new did of the same car does not reset its history: reviews are found by VIN, the agent checks the link itself', async () => {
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
    const rv = await me.review({ agreement: id, role: 'car', rating: 2, text: 'was rude, smoked in the car' });
    expect(rv.sent).toEqual([w.indexer.did]);

    // the same car (the same VIN) gets a new did and goes online with a clean slate
    cheap.goOffline();
    const reborn = await w.addCar('cheap-reborn', { at: { lat_e6: 55_752_000, lon_e6: 37_612_000 }, vin: 'XTA00000000000001', plate: 'A001AA77', driver: { document: '7700000001' },
      opts: { tariff: { base: 5_000, per_km: 1_500, min: 10_000, currency: CUR }, class: 'standard', seats: 4, ...fast } });
    expect(reborn.did).not.toBe(cheap.did);
    const r2 = await bids({}, 3);
    r2.close();
    const again = await quoteRide(me, byCar(r2.list, reborn));
    expect(again.car_anchor).toBe(checked.car_anchor);
    expect(again.driver_anchor).toBe(checked.driver_anchor);       // and the driver is the same — by document, not by key
    const rep = await carReputation(me, again, w.trustedChains);
    expect(rep.reviewed_deals).toBe(1);
    expect(rep.rating).toBe(2);
    reborn.goOffline();
  });
});

describe('6. AI through the gateway', () => {
  test('the AI orders and chooses, the person confirms the payment and shows the meeting code — the AI does not see the code', async () => {
    const gw = await Gateway.init(w.dir + 'gateway');
    await gw.agent.applyCredential(w.registry.did, w.registryUrl, { name: 'Person with a gateway', document: { country: 'RU', number: 'pass-gw' } });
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
      expect(book.status).toBe('waiting for the person\'s confirmation');
      await gw.decide(book.confirmation, true);                    // the person on their page
      const done = await next(e => e.kind === 'action.done' || e.kind === 'action.failed');
      if (done.kind !== 'action.done') throw new Error(`the action was not performed: ${JSON.stringify(done.data)}`);
      const id = done.data.result.agreement as HashId;
      await when(comfort.node.party!, e => e.escrow === id && e.kind === 'deposit');
      await comfort.arrived(id);
      await next(e => e.kind === 'escrow.fact' && e.data.agreement === id && e.data.change.event === 'arrived');
      // boarding over the near channel: the person confirms on their page, the AI sees only the request
      const [carEnd, phone] = proximityPair();
      const answered = gw.answerMeeting(phone);
      const boarded = comfort.board(id, carEnd);
      const ask = await next(e => e.kind === 'confirmation.requested' && String(e.data.title).startsWith('Meeting'));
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

describe('7. arbiter — a court for ride disputes', () => {
  test('a dispute after the ride: the sides\' deposits, a ruling with hidden amounts, the loser pays the arbiter', async () => {
    await quiet();
    const r = await bids({}, 2);
    r.close();
    const car = comfort, b = byCar(r.list, comfort);
    const checked = await quoteRide(me, b, w.arbiters);
    expect(checked.arbiter?.candidates.map(c => c.did)).toEqual([w.arbiter.a.did]);
    const fee = checked.arbiter!.fee.amount;
    expect(fee).toBe(tariffFee(TAXI_ARBITER_TARIFF, b.price.amount)!);   // the bracket of the ride price
    const p0 = bal(me.party!), c0 = bal(car.node.party!), a0 = bal(w.arbiter.a.node.party!);
    const id = await bookRide(me, checked, { chain: w.chain, pickup: home, dropoff: office, route, policy });
    await deposited(car.node.party!, id, 'car');   // the penalty and the guarantee of the arbiter's fee
    await car.arrived(id);
    await boardNear(car, me, id);
    await car.dropped(id);
    expect((await disputeRide(me, id, 'took a long route, it cost twice as much')).status).toBe('open');
    const c = closed(me.party!, id);
    const half = Math.round(b.price.amount / 2);
    expect((await w.arbiter.a.rule(id, { amounts: { car: half }, forfeit: ['car'], reason: 'the route was lengthened without the passenger\'s consent' })).ok).toBe(true);
    await c;
    await balanceIs(w.arbiter.a.node.party!, a0 + fee);              // the fee — from the car's guarantee
    await balanceIs(car.node.party!, c0 + half - fee);
    await balanceIs(me.party!, p0 - half);                           // half back, the passenger's deposit came back
  });
});

describe('8. where the car is', () => {
  test('after booking the passenger sees the car as a stream from the car itself; an outsider does not', async () => {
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
    expect(seen[0]!.lat_e6).toBe(car.position.lat_e6);              // at once — where the car is now
    await car.moveTo({ lat_e6: 55_750_500, lon_e6: 37_610_500 });
    await got;                                                       // arrived at the moment of movement
    t.close();
    const stranger = await w.addPassenger('stranger', 10_000);
    // an outsider subscribes to the car directly — the car refuses: it is not their ride
    const carUrl = (me.deals.agreement(id)!.offer.terms as { car_url: string }).car_url;
    const bad = subscribeStream(carUrl, stranger.keys, car.did, 'taxi.track', { agreement: id }, { onEvent: () => {} });
    await expect(bad.ready).rejects.toThrow(/not your ride/);
    bad.close();
    const c = closed(me.party!, id);
    await me.deals.fact(id, 'cancel');
    await c;
  });
});

describe('9. driver reputation', () => {
  test('the driver moved to another car — their history goes with them: by the document anchor, not by the car', async () => {
    // the same driver (document 7700000001) who got the "2" review in scenario 5 — in a new car with another VIN
    const moved = await w.addCar('moved', { at: { lat_e6: 55_752_500, lon_e6: 37_612_500 }, vin: 'XTA00000000000099', plate: 'X099XX77', driver: { document: '7700000001' },
      opts: { tariff: { base: 5_000, per_km: 1_500, min: 10_000, currency: CUR }, class: 'van', seats: 7, ...fast } });
    const r = await bids({ class: 'van', seats: 6 }, 1);
    r.close();
    const checked = await quoteRide(me, byCar(r.list, moved));
    expect((await carReputation(me, checked, w.trustedChains)).reviewed_deals).toBe(0);   // the car is new
    const rep = (await driverReputation(me, checked, w.trustedChains))!;
    expect(rep.reviewed_deals).toBe(1);                                                   // but the driver is not
    expect(rep.rating).toBe(2);
    moved.goOffline();
  });
});

describe('10. paid waiting, meter, pre-order', () => {
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
  const tariff = { base: 5_000, per_km: 1_500, min: 10_000, currency: CUR };
  const near = (n: number) => ({ lat_e6: 55_751_000 + n * 300, lon_e6: 37_611_000 + n * 300 });
  const dropped = (id: HashId) => when(me.party!, e => e.escrow === id && e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'dropped');
  /** Drop-off, checking the bill, "ok" and closing; returns the outcome of the check. */
  async function finish(car: Car, id: HashId, checked: Awaited<ReturnType<typeof quoteRide>>, track?: { lat_e6: number; lon_e6: number }[]) {
    const d = dropped(id);
    expect((await car.dropped(id)).ok).toBe(true);
    await d; await me.party!.idle();
    return checkFare(me, id, checked, { policy, ...(track ? { track } : {}) });
  }

  test('the passenger came out after the free waiting: the cap is locked, the car gets the price plus the waiting, the rest came back', async () => {
    const waiter = await w.addCar('waiter', { at: near(1), vin: 'XTA00000000000007', plate: 'T007TT77', driver: { document: '7700000007' },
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
    await sleep(3_500);                                               // free for 1.5 s, paid after that; not a no-show yet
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
    expect(checked.fare.cap).toBe(Math.ceil(12_500 * 1.5));             // an estimate for a 5 km route, locked with a margin
    const id = await bookRide(me, checked, { chain: w.chain, pickup: home, dropoff: office, route, policy });
    await car.moveTo(home);
    expect((await car.arrived(id)).ok).toBe(true);
    expect((await boardNear(car, me, id)).ok).toBe(true);
    const via = { lat_e6: 55_790_000, lon_e6: 37_610_000 };            // a detour: longer than expected
    await car.moveTo(via); await car.moveTo(office);
    return { id, checked, track: [home, via, office] };               // the track of the passenger's phone
  };

  test('by the meter: the detour is longer than the estimate — the car gets the tariff for the actual distance, checked against the phone\'s track', async () => {
    const meter = await w.addCar('meter', { at: near(2), vin: 'XTA00000000000008', plate: 'C008CC77', driver: { document: '7700000008' }, opts: { tariff, class: 'business', seats: 4, ...fast } });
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

  test('the meter is inflated by 30% — the agent does not confirm: the bill is above its own distance', async () => {
    const greedy = await w.addCar('greedy', { at: near(3), vin: 'XTA00000000000009', plate: 'Y009YY77', driver: { document: '7700000009' }, opts: { tariff, class: 'premium', seats: 4, ...fast, meter_bias_bp: 13_000 } });
    const { id, checked, track } = await meterRide(greedy, 'premium');
    const c = await finish(greedy, id, checked, track);
    expect(c.ok).toBe(false);
    expect(c.fare!).toBeGreaterThan(c.expected);
  });

  test('pre-order: the car is free until "time to go" (a one-shot trigger), does not take an order that would interfere, arrives on time', async () => {
    const pre = await w.addCar('pre', { at: near(4), vin: 'XTA00000000000010', plate: 'X010XX77', driver: { document: '7700000010' }, opts: { tariff, class: 'minivan', seats: 6, ...fast, preorder_lead_ms: 3_000 } });
    await quiet();
    const p0 = bal(me.party!), c0 = bal(pre.node.party!);
    const at = new Date(Date.now() + 20_000);                    // a margin: under load the booking takes longer than 6 s
    const r = await bids({ class: 'minivan', at }, 1);
    r.close();
    expect(r.list[0]!.eta_s).toBeGreaterThanOrEqual(7);
    const checked = await quoteRide(me, r.list[0]!);
    expect(checked.terms.at).toBe(at.toISOString());
    const id = await bookRide(me, checked, { chain: w.chain, pickup: home, dropoff: office, route, policy });
    expect(pre.status).toBe('free');
    const now = await bids({ class: 'minivan' }, 0);                  // a ride of 15 minutes now would not finish before the pre-order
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
