// Taxi (ADR 0012): a request goes to the cars nearby, each names its price; the car and the driver's shift are checked, boarding is a meeting of two devices.
import { applyForCredential, awaitCredential, distanceM, generateKeyPair, HttpChannel, proximityPair, selectDisclosures, type HashId, type Json, type KeyPair } from 'accord-core';
import { medicalPolicy, taxiRegistryPolicy } from '../../../accord-verifier/examples/taxi-registry/policy.ts';
import { TaxiIndexer } from '../../../accord-indexer/examples/taxi-indexer/taxi-indexer.ts';
import { serveTaxiIndexer } from '../../../accord-indexer/examples/taxi-indexer/service.ts';
import { Car } from '../../../accord-node/examples/taxi/car-service.ts';
import { signShift, type BundleT } from '../../../accord-node/examples/taxi/profile.ts';
import { bookRide, orderRide, quoteRide, type RideBid } from '../../../accord-agent/examples/taxi/ride.ts';
import { join } from 'node:path';
import { areaByName, type Geo } from '../phuket.ts';
import { offset } from '../random.ts';
import { closed, DAY, deposited, must, type Registry, type StartSphere } from './site.ts';

const CARS = [
  { id: 'taxi-1', plate: 'กข 1201', model: 'Toyota Vios', color: 'white', area: 'Patong', base: 50_00, km: 12_00, driver: 'Anan' },
  { id: 'taxi-2', plate: 'กข 3408', model: 'Honda City', color: 'silver', area: 'Kathu', base: 40_00, km: 14_00, driver: 'Boonsri' },
  { id: 'taxi-3', plate: 'กข 5577', model: 'Toyota Camry', color: 'black', area: 'Karon', base: 90_00, km: 18_00, driver: 'Decha' },
];
const policy = { grace_ms: 60_000, free_wait_ms: 60_000, confirm_ms: 20_000 };

export const taxi: StartSphere = async s => {
  const registry = await s.registry('taxi-registry', 'Taxi Registry', taxiRegistryPolicy(), ['person', 'vehicle']);
  const clinic = await s.registry('taxi-medical', 'Pre-shift Medical Station', medicalPolicy(25), ['person']);
  const ti = await TaxiIndexer.init(join(s.dir, 'taxi-indexer'), { accreditors: { [s.accreditor.did]: s.accreditor.url }, chains: s.trustedChains, name: 'Taxi Index' });
  const srv = serveTaxiIndexer(ti, 0), index = { did: ti.did, url: `http://127.0.0.1:${srv.port}` };
  s.onStop(() => { srv.stop(true); ti.stop(); });
  s.add({ id: 'indexer-taxi', role: 'indexer', name: 'Taxi Index', did: ti.did, url: index.url });

  const passport = async (keys: KeyPair, r: Registry, claims: Record<string, Json>, show: string[]): Promise<BundleT> => {
    const a = await applyForCredential(new HttpChannel(r.url), keys, r.v.did, { kind: 'person', claims }), done = a.credential ? a : await awaitCredential(r.url, keys, r.v.did, a.id);
    if (!done.credential || !done.disclosures) throw new Error(`passport not issued: ${done.reason ?? done.status}`);
    return { credential: done.credential, disclosures: selectDisclosures(done.disclosures, show) };
  };
  const cars: Car[] = [];
  for (const [i, c] of CARS.entries()) {
    let car!: Car;
    await s.member({ id: c.id, role: 'driver', name: `${c.model}, ${c.driver}`, from: registry, kind: 'vehicle',
      claims: { vin: `MR0PHUKET00000${i + 1}`, country: 'TH', plate: c.plate, model: c.model, color: c.color, inspection_until: new Date(Date.now() + 180 * DAY).toISOString() },
      where: { profile: { description: `${c.color} ${c.model}, ${c.plate}` } },
      serve: n => { car = new Car(n, { chains: [s.chain.did], policy, arbiters: s.accepted, tariff: { base: c.base, per_km: c.km, min: 80_00, currency: s.currency }, class: 'standard', seats: 4, speed_mps: 1_000, min_eta_s: 20 }, areaByName(c.area).geo); return { behavior: car.behavior(), streams: car.streams() }; } });
    const dk = generateKeyPair(), number = `830000000${i + 1}`;
    car.setShift(signShift(dk, { car: car.did, from: new Date(Date.now() - 60_000), until: new Date(Date.now() + DAY), credentials: [
      await passport(dk, registry, { name: c.driver, document: { country: 'TH', number }, driver_license: `83 ${number}` }, ['taxi_driver', 'anchor', 'human']),
      await passport(dk, clinic, { medical_ok: true }, ['medical_ok'])] }));
    await car.goOnline(index);
    cars.push(car);
  }
  const me = await s.person({ id: 'rider', name: 'Emma Wilson', from: registry, area: 'Patong', indexers: [index] });
  const phone = me.party!;

  return { id: 'taxi', async story(t) {
    const from = areaByName(t.r.pick(['Patong', 'Kathu', 'Karon'])), to = areaByName(t.r.pick(['Phuket Town', 'Chalong', 'Kamala', 'Kata', 'Rawai'].filter(x => x !== from.name)));
    const pickup: Geo = offset(from.geo, t.r.int(100, 900), t.r.int(0, 359)), dropoff: Geo = offset(to.geo, t.r.int(100, 900), t.r.int(0, 359));
    const m = Math.round(distanceM(pickup, dropoff) * 1.3), route = { distance_m: m, duration_s: Math.round(m / 9) };
    // the cars answer over an open connection; we wait for all of them, but not longer than a few seconds
    const bids: RideBid[] = [];
    let all = () => {};
    const enough = new Promise<void>(r => { all = r; });
    const order = orderRide(me, { indexer: index, pickup, dropoff, route, mode: 'tariff' }, b => { bids.push(b); if (bids.length >= cars.length) all(); });
    const { cars: near } = await order.ready;
    if (near) await Promise.race([enough, t.pause(5, 6)]);
    order.close();
    const best = bids.sort((a, b) => a.price.amount - b.price.amount)[0];
    if (!best) return t.log(`taxi: no cars near ${from.name}`);
    const id: HashId = await bookRide(me, await quoteRide(me, best, s.arbiters), { chain: s.chain, pickup, dropoff, route, policy });
    const car = cars.find(c => c.did === best.car)!;
    t.log(`taxi: ${from.name} → ${to.name}`);
    await deposited(car.node.party!, id, 'car');
    await car.moveTo(pickup);
    must(await car.arrived(id), 'the car arrived');
    await t.pause(3, 6);
    const [door, hand] = proximityPair();
    const [met] = await Promise.all([car.board(id, door), me.answerMeeting(hand, q => q.escrow === id && q.peerRole === 'car')]);
    must(met, 'boarding');
    for (const k of [0.33, 0.66, 1]) { await t.pause(2, 4); await car.moveTo({ lat_e6: Math.round(pickup.lat_e6 + (dropoff.lat_e6 - pickup.lat_e6) * k), lon_e6: Math.round(pickup.lon_e6 + (dropoff.lon_e6 - pickup.lon_e6) * k) }); }
    must(await car.dropped(id), 'drop-off');
    if (t.r.chance(0.8)) { await t.pause(2, 5); must(await me.deals.fact(id, 'ok'), 'the ride is confirmed'); }   // otherwise the network pays by itself when the time runs out
    await closed(phone, id);
    await car.moveTo(areaByName(CARS[cars.indexOf(car)]!.area).geo);   // back to where it waits for the next order
  } };
};
