// Buying a vehicle (ADR 0078): the registry writes the new owner down, and at that very moment the money moves; the duty goes to the state in the same deal.
import { proximityPair, type HashId } from 'accord-core';
import { propertyRegistryPolicy } from '../../../accord-verifier/examples/property-registry/policy.ts';
import { Registry } from '../../../accord-node/examples/property/registry-service.ts';
import { Seller, type Listing } from '../../../accord-node/examples/property/seller-service.ts';
import { buyProperty, collectTitle, quoteProperty, registeredDigest, signHandover } from '../../../accord-agent/examples/property/buy.ts';
import { areaByName } from '../phuket.ts';
import { closed, MINUTE, must, photos, until, type StartSphere } from './site.ts';

const CARS = [['Toyota', 'Hilux Revo', 2021, 48_000, 520_000], ['Honda', 'PCX 160', 2022, 6_100, 68_000], ['Mazda', 'CX-5', 2020, 61_000, 610_000], ['Yamaha', 'NMAX 155', 2023, 2_300, 74_000]] as const;

export const property: StartSphere = async s => {
  const people = await s.registry('property-registry', 'Registry of Owners', propertyRegistryPolicy(), ['person', 'organization']);
  const ix = await s.indexer('indexer-property', 'Vehicles and Homes Index', 'property-indexer', { require_credential: ['organization', 'person'] });
  let office!: Registry, dealer!: Seller;
  const o = await s.member({ id: 'transport-office', role: 'office', name: 'Vehicle Registration Office', from: s.notary, claims: { legal_name: 'Vehicle Registration Office', title_registry: true }, where: { profile: { description: 'Writes down who owns a vehicle' } },
    serve: n => { office = new Registry(n, { chains: [s.chain.did], trust: s.feed, fee: { amount: 500_00, currency: s.currency }, duty_bp: 50, term_ms: 10 * MINUTE, auto: true }); return { behavior: office.behavior(), extra: office.handlers() }; } });
  must(await office.node.bindPassport(), 'the registration office');   // it revokes the old papers in the network
  await s.member({ id: 'car-dealer', role: 'dealer', name: 'Second Gear', from: people, claims: { legal_name: 'Second Gear' }, where: { profile: { description: 'Used cars and motorbikes' } },
    serve: n => { dealer = new Seller(n, { chains: [s.chain.did], arbiters: s.accepted, registry: { did: o.did, url: o.url }, handover_ms: 20 * MINUTE }); return { behavior: dealer.behavior() }; } });
  s.onStop(() => dealer.stop());
  await dealer.node.fetchSchemas(ix.did, ix.url);
  const me = await s.person({ id: 'car-buyer', name: 'Hugo Martin', from: people, area: 'Chalong', indexers: [ix], funds: 5_000_000_000 }), phone = me.party!;
  let n = 0;

  return { id: 'property', async story(t) {
    const [make, model, year, mileage_km, thb] = t.r.pick(CARS), id = `VIN-${year}${String(++n).padStart(6, '0')}`, description = `${make} ${model}, ${year}`;
    const card: Omit<Listing, 'title'> = { property: id, kind: 'vehicle', description, price: { amount: thb * 100, currency: s.currency }, location: areaByName('Chalong').geo, make, model, year, mileage_km };
    dealer.list({ ...card, title: office.enroll(dealer.did, { property: id, kind: 'vehicle', description }) });
    await dealer.node.publish(ix.did, 'property', 'property.listing', card as never);
    if (n === 1) await dealer.node.register(ix.did, ['organization', 'legal_name']);   // the index takes a journal that has something in it
    await t.pause(2, 4);
    const { hits } = await me.searchEverywhere({ schema: 'property', type: 'property.listing', filters: [{ path: 'kind', op: 'eq', value: 'vehicle' }], near: { ...areaByName('Chalong').geo, radius_m: 30_000 } });
    const hit = hits.find(h => (h.record.body as { property: string }).property === id);
    if (!hit) throw new Error('the listing is not found');
    const deal: HashId = await buyProperty(me, await quoteProperty(me, hit, { arbiters: s.arbiters }), { chain: s.chain });
    t.log(`property: ${description}, ฿${thb}`);
    await until(phone, deal, () => !!registeredDigest(me, deal));
    await collectTitle(me, deal);   // the new paper is already in the buyer's name
    await t.pause(5, 10);
    const act = dealer.handoverAct(deal, { items: ['2 keys', 'service book'], photos: photos(t.r), mileage_km: mileage_km + t.r.int(5, 40) }), [x, y] = proximityPair();
    must((await Promise.all([dealer.handOver(deal, act, x), signHandover(me, deal, act, y)]))[0], 'the handover');
    await closed(phone, deal);
  } };
};
