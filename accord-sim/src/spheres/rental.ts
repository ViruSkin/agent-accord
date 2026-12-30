// Rental of scooters and cars (ADR 0013): the license and the vehicle's passport are checked, handover and return under acts signed at a meeting, only the days used are paid.
import { applyForCredential, awaitCredential, generateKeyPair, HttpChannel, proximityPair, selectDisclosures, type HashId } from 'accord-core';
import { rentalRegistryPolicy } from '../../../accord-verifier/examples/rental-registry/policy.ts';
import { publishFleet, RentalOwner, type Unit } from '../../../accord-node/examples/rental/owner-service.ts';
import { bookRental, quoteRental, signHandover, signReturn } from '../../../accord-agent/examples/rental/rent.ts';
import { areaByName } from '../phuket.ts';
import { closed, DAY, deposited, MINUTE, must, photos, until, type StartSphere } from './site.ts';

const FLEET: { id: string; name: string; units: Pick<Unit, 'plate' | 'kind' | 'category' | 'model'>[]; day: number[]; deposit: number[]; area: string }[] = [
  { id: 'rent-wheels', name: 'Andaman Wheels', area: 'Patong', day: [350, 1500], deposit: [4000, 10000], units: [{ plate: 'ภก 2001', kind: 'scooter', category: 'A', model: 'Yamaha NMAX 155' }, { plate: 'ภก 3001', kind: 'car', category: 'B', model: 'Toyota Yaris' }] },
  { id: 'rent-kata', name: 'Kata Scooters', area: 'Kata', day: [300, 250], deposit: [3000, 3000], units: [{ plate: 'ภก 4001', kind: 'scooter', category: 'A', model: 'Honda PCX 160' }, { plate: 'ภก 4002', kind: 'scooter', category: 'A', model: 'Honda Click 125' }] },
];

export const rental: StartSphere = async s => {
  const registry = await s.registry('vehicle-registry', 'Registry of Vehicles and Drivers', rentalRegistryPolicy(), ['person', 'organization', 'vehicle']);
  const ix = await s.indexer('indexer-rental', 'Rental Index', 'rental-indexer', { require_credential: ['organization', 'person'] });
  const owners: RentalOwner[] = [];
  for (const f of FLEET) {
    let owner!: RentalOwner;
    // a day of rent takes twenty seconds here
    await s.member({ id: f.id, role: 'rental', name: f.name, from: registry, claims: { legal_name: f.name }, where: { profile: { description: f.units.map(u => u.model).join(', ') } },
      serve: n => { owner = new RentalOwner(n, { chains: [s.chain.did], trust: s.feed, arbiters: s.accepted, day_ms: 20_000, handover_grace_ms: 3 * MINUTE, return_grace_ms: MINUTE, claim_ms: 10_000 }); return { behavior: owner.behavior(), extra: owner.handlers() }; } });
    for (const [i, u] of f.units.entries()) {
      const keys = generateKeyPair(), a = await applyForCredential(new HttpChannel(registry.url), keys, registry.v.did, { kind: 'vehicle', claims: { vin: `VIN-${u.plate}`, country: 'TH', plate: u.plate, model: u.model, category: u.category, keeper: owner.did, inspection_until: new Date(Date.now() + 180 * DAY).toISOString() } });
      const p = a.credential ? a : await awaitCredential(registry.url, keys, registry.v.did, a.id);
      if (!p.credential || !p.disclosures) throw new Error(`the vehicle's passport was not issued: ${p.reason ?? p.status}`);
      owner.addUnit({ ...u, keys, location: areaByName(f.area).geo, per_day: { amount: f.day[i]! * 100, currency: s.currency }, deposit: { amount: f.deposit[i]! * 100, currency: s.currency },
        bundle: { credential: p.credential, disclosures: selectDisclosures(p.disclosures, ['vehicle', 'plate', 'model', 'category', 'inspection_until', 'keeper', 'anchor']) } });
    }
    await owner.node.fetchSchemas(ix.did, ix.url);
    await publishFleet(owner, ix.did, { name: f.name, kind: 'company' });
    await owner.node.register(ix.did, ['organization', 'legal_name']);
    owners.push(owner);
  }
  const me = await s.person({ id: 'renter', name: 'Daniel Kim', from: registry, area: 'Karon', claims: { licenses: ['A', 'B'] }, indexers: [ix] }), phone = me.party!;

  return { id: 'rental', async story(t) {
    const { hits } = await me.searchEverywhere({ schema: 'rental', type: 'rental.vehicle', filters: [{ path: 'category', op: 'eq', value: t.r.chance(0.7) ? 'A' : 'B' }], near: { ...areaByName('Karon').geo, radius_m: 20_000 } });
    if (!hits.length) return t.log('rental: nothing is free');
    const hit = t.r.pick(hits), owner = owners.find(o => o.did === hit.author)!, days = t.r.int(1, 3);
    const q = await quoteRental(me, hit, { from: new Date(), days, arbiters: s.arbiters });
    const id: HashId = await bookRental(me, q, { chain: s.chain });
    t.log(`rental: ${String(q.unit.model)} for ${days} days`);
    await deposited(owner.node.party!, id, 'owner');
    // the renter's security deposit is a payment of its own
    await until(owner.node.party!, id, d => d.lines.some(l => l?.funder === 'renter' && !!(d.plan.payouts[l.payout] as { from_deposit?: string }).from_deposit));
    await t.pause(2, 4);
    const km = t.r.int(3_000, 30_000), out = owner.handoverAct(id, { photos: photos(t.r), odometer_km: km, fuel_pct: 100 });
    const meet = async (take: boolean, act: typeof out) => {
      const [desk, hand] = proximityPair();
      const [r] = await Promise.all([take ? owner.handOver(id, act, desk) : owner.takeBack(id, act, desk), take ? signHandover(me, id, act, q, hand) : signReturn(me, id, act, out, q, hand)]);
      must(r, take ? 'handover' : 'return');
    };
    await meet(true, out);
    await t.pause(8, 15 * days);
    await meet(false, owner.returnAct(id, { photos: photos(t.r), odometer_km: km + t.r.int(20, 250), fuel_pct: t.r.int(40, 95) }));
    await closed(phone, id);   // the deposit comes back by itself when the time for a damage claim runs out
  } };
};
