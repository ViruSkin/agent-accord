// A pharmacy (ADR 0014): the prescription is a document of the patient; the pharmacy sees the medicine but not the diagnosis, and nobody sells by it twice.
import { applyForCredential, awaitCredential, generateKeyPair, HttpChannel, proximityPair, selectDisclosures, type HashId, type Json, type SchemaBody } from 'accord-core';
import { healthRegistryPolicy } from '../../../accord-verifier/examples/health-registry/policy.ts';
import { Clinic } from '../../../accord-node/examples/clinic/clinic-service.ts';
import { pharmacyBehavior } from '../../../accord-node/examples/pharmacy/pharmacy-service.ts';
import { handOut } from '../../../accord-node/examples/shop/shop-service.ts';
import { publishCatalog, type ShopFile } from '../../../accord-node/examples/shop/publish-catalog.ts';
import { buy } from '../../../accord-agent/examples/commerce/buy.ts';
import { areaByName } from '../phuket.ts';
import { closed, DAY, must, readJson, type StartSphere } from './site.ts';

const RX = [{ inn: 'amoxicillin', form: 'capsules', dose: '500 mg', diagnosis: 'acute pharyngitis' }, { inn: 'metformin', form: 'tablets', dose: '850 mg', diagnosis: 'type 2 diabetes' }];
const NAME = 'Lotus Pharmacy';

export const pharmacy: StartSphere = async s => {
  const registry = await s.registry('doctors-registry', 'Registry of Doctors', healthRegistryPolicy(), ['person', 'organization']);
  const ix = await s.indexer('indexer-pharmacy', 'Pharmacy Index', 'goods-indexer', { required_claims: ['organization', 'legal_name'] });
  const geo = areaByName('Karon').geo, policy = { confirm_ms: 30_000, handover_ms: 10 * 60_000, pickup_ms: 20 * 60_000 };
  let c!: Clinic;
  const clinic = await s.member({ id: 'family-doctor', role: 'clinic', name: 'Karon Family Doctor', from: registry, claims: { legal_name: 'Karon Family Doctor', license_number: 'PK-00-0002', license_kind: 'clinic' }, where: { profile: { description: 'Writes prescriptions' } },
    serve: n => { c = new Clinic(n, readJson<SchemaBody>('accord-node', 'examples/clinic/card-schema.json')); return { extra: c.handlers() }; } });
  const keys = generateKeyPair(), a = await applyForCredential(new HttpChannel(registry.url), keys, registry.v.did, { kind: 'person', claims: { full_name: 'Dr. Ratree N.', license_number: 'MD-ratree', specialty: 'general practitioner' } });
  const lic = a.credential ? a : await awaitCredential(registry.url, keys, registry.v.did, a.id);
  if (!lic.credential || !lic.disclosures) throw new Error(`the license was not issued: ${lic.reason ?? lic.status}`);
  const doctor = { keys, passport: { credential: lic.credential, disclosures: selectDisclosures(lic.disclosures, ['full_name', 'specialty', 'may_prescribe']) } };

  // the example pharmacy, moved to the island
  const data = JSON.parse(JSON.stringify(readJson('accord-node', 'examples/pharmacy/pharmacy.json')).replaceAll('"RUB"', JSON.stringify(s.currency)).replaceAll('"quantity":50}', '"quantity":50000}').replaceAll('"quantity":100}', '"quantity":50000}')) as ShopFile;
  Object.assign(data, { organization_claims: { legal_name: NAME }, disclose: ['organization', 'legal_name'] });
  (data.shop as Record<string, Json>).name = NAME;
  data.locations = data.locations.map(l => ({ ...(l as Record<string, Json>), name: NAME, address: 'Patak Road, Karon', geo }));
  const shop = await s.member({ id: 'pharmacy', role: 'pharmacy', name: NAME, from: s.notary, claims: { legal_name: NAME }, where: { profile: { description: 'With and without a prescription' } },
    serve: n => ({ behavior: pharmacyBehavior(n, { chains: [s.chain.did], arbiters: s.accepted, policy, feed: s.feed, healthRegistries: [registry.v.did] }) }) });
  must(await shop.node.bindPassport(), 'the pharmacy');   // it writes the used prescriptions down in the network
  await shop.node.fetchSchemas(ix.did, ix.url);
  await publishCatalog(shop.node, ix.did, 'goods', data);
  await shop.node.register(ix.did, data.disclose);
  const me = await s.person({ id: 'rx-patient', name: 'Karl Lindqvist', from: s.notary, area: 'Karon', indexers: [ix] }), phone = me.party!;

  return { id: 'pharmacy', async story(t) {
    const { diagnosis, ...drug } = t.r.pick(RX);
    const rx = c.issue({ doctor, holder: me.did, type: 'health.rx', fields: { ...drug, quantity: 1, diagnosis, patient_name: 'Karl Lindqvist' }, ttlMs: 30 * DAY, uses: { count: 1, interval_ms: 0 } });
    await me.fetchDocuments(clinic.did, clinic.url);
    t.log(`pharmacy: a prescription for ${drug.inn}`);
    await t.pause(3, 6);
    const r = await buy(me, { query: { schema: 'goods', type: 'commerce.listing', filters: [{ path: 'category', op: 'eq', value: 'pharmacy.rx' }, { path: 'variants.attributes.inn', op: 'eq', value: drug.inn }] }, quantity: 1, zone: geo,
      address: { city: 'Phuket', street: 'Karon', name: 'Karl Lindqvist', phone: '-' }, chain: s.chain, arbiters: s.arbiters, policy, fulfillment: 'pickup', documents: [me.documents.present(rx.document.id, ['inn', 'form', 'dose', 'quantity'])] });
    if (!r.ok) throw new Error((r.refusals ?? []).map(x => x.reason).join('; '));
    const id = r.agreementId as HashId;
    await t.pause(4, 8);
    must(await shop.node.fact(id, 'ready'), 'ready');
    await t.pause(4, 8);
    const [counter, hand] = proximityPair();
    must((await Promise.all([handOut(shop.node, id, counter), me.answerMeeting(hand, q => q.escrow === id)]))[0], 'handed out');
    await t.pause(2, 5);
    must(await me.deals.fact(id, 'received'), 'received');
    await closed(phone, id);
    t.log('pharmacy: sold, the prescription is used up for every pharmacy at once');
  } };
};
