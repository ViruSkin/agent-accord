// A visit to a doctor (ADR 0015): the patient pays alone or together with a health insurer, the visit begins with a meeting at the desk, the record goes to the patient only.
import { applyForCredential, awaitCredential, generateKeyPair, HttpChannel, proximityPair, selectDisclosures, type HashId, type SchemaBody } from 'accord-core';
import { healthRegistryPolicy } from '../../../accord-verifier/examples/health-registry/policy.ts';
import { Clinic, type Doctor } from '../../../accord-node/examples/clinic/clinic-service.ts';
import { ClinicDesk, type ClinicFile } from '../../../accord-node/examples/clinic/visit-service.ts';
import { HealthInsurer } from '../../../accord-insurer/examples/health/health-insurer.ts';
import { arrive, bookVisit, cancelVisit, confirmVisit, quoteVisit } from '../../../accord-agent/examples/clinic/visit.ts';
import { areaByName } from '../phuket.ts';
import { closed, DAY, deposited, must, readJson, type StartSphere } from './site.ts';
import type { Did } from 'accord-core';

const NAME = 'Banyan Clinic';
export const clinic: StartSphere = async s => {
  const registry = await s.registry('health-registry', 'Registry of Medical Licenses', healthRegistryPolicy(), ['person', 'organization']);
  const ix = await s.indexer('indexer-clinic', 'Clinic Index', 'clinic-indexer', { required_claims: ['organization', 'legal_name'] });
  const cur = s.currency, claims = { legal_name: NAME, license_number: 'PK-00-0001', license_kind: 'clinic' };
  const data: ClinicFile = { organization_claims: claims, disclose: ['organization', 'legal_name'],
    card: { name: NAME, description: 'Therapy, dentistry', address: 'Chao Fah East Road, Wichit', geo: areaByName('Wichit').geo, hours: 'Mo-Su 08:00-20:00' },
    doctors: [{ id: 'malai', name: 'Dr. Malai S.', specialty: 'general practitioner' }, { id: 'krit', name: 'Dr. Krit P.', specialty: 'dentist' }],
    services: [{ code: 'therapy-visit', title: 'General practitioner visit', category: 'therapy', specialty: 'general practitioner', price: { amount: 900_00, currency: cur }, duration_min: 30, doctors: ['malai'] },
      { code: 'dental-filling', title: 'Dental filling', category: 'dentistry', specialty: 'dentist', price: { amount: 1_800_00, currency: cur }, duration_min: 60, doctors: ['krit'] }],
    rules: { no_show_pct: 20, penalty: { amount: 200_00, currency: cur }, free_cancel_before_min: 120, late_grace_min: 15, confirm_hours: 0.01 } };
  const insurers: Did[] = [], clinics: Did[] = [];
  let c!: Clinic, desk!: ClinicDesk, insurer!: HealthInsurer;
  const place = await s.member({ id: 'clinic', role: 'clinic', name: NAME, from: registry, claims, where: { profile: { description: 'General practitioner and dentist, Wichit' } },
    serve: n => { c = new Clinic(n, readJson<SchemaBody>('accord-node', 'examples/clinic/card-schema.json')); desk = new ClinicDesk(c, data, { chains: [s.chain.did], arbiters: s.accepted, insurers }); return { behavior: desk.behavior(), extra: c.handlers() }; } });
  clinics.push(place.did);
  await place.node.fetchSchemas(ix.did, ix.url);
  await desk.publish(ix.did);
  await place.node.register(ix.did, data.disclose);
  const ins = await s.member({ id: 'health-insurer', role: 'health-insurer', name: 'Lotus Health Insurance', from: s.notary, claims: { legal_name: 'Lotus Health Insurance' }, where: { profile: { description: 'Pays its share of a visit by the policy' } },
    serve: n => { insurer = new HealthInsurer(n, { view: s.feed.view, clinics, chains: [s.chain.did] }); return { behavior: insurer.behavior(), extra: insurer.handlers() }; } });
  insurers.push(ins.did);
  const doctors = new Map<string, Doctor>();
  for (const d of data.doctors) {
    const keys = generateKeyPair(), a = await applyForCredential(new HttpChannel(registry.url), keys, registry.v.did, { kind: 'person', claims: { full_name: d.name, license_number: `MD-${d.id}`, specialty: d.specialty } });
    const p = a.credential ? a : await awaitCredential(registry.url, keys, registry.v.did, a.id);
    if (!p.credential || !p.disclosures) throw new Error(`the license was not issued: ${p.reason ?? p.status}`);
    doctors.set(d.specialty, { keys, passport: { credential: p.credential, disclosures: selectDisclosures(p.disclosures, ['full_name', 'specialty', 'may_prescribe']) } });
  }
  const me = await s.person({ id: 'patient', name: 'Peter Novak', from: s.notary, area: 'Wichit', indexers: [ix] }), phone = me.party!;
  const policy = insurer.issuePolicy(me.did, { plan: 'basic', covers: ['therapy'], excludes: ['dentistry'], annual_limit: { amount: 100_000_000, currency: cur }, copay_pct: 10 });
  await me.fetchDocuments(ins.did, ins.url);

  return { id: 'clinic', async story(t) {
    const category = t.r.chance(0.65) ? 'therapy' : 'dentistry';
    const { hits } = await me.searchEverywhere({ schema: 'clinic', type: 'clinic.service', filters: [{ path: 'category', op: 'eq', value: category }] });
    if (!hits[0]) return t.log('clinic: no such service');
    const q = await quoteVisit(me, hits[0], { at: new Date(Date.now() + DAY + t.r.int(0, 20 * 24 * 60) * 60_000), arbiters: s.arbiters, insurance: category === 'therapy' ? { insurer: ins.did, url: ins.url, policy: policy.document.id } : null });
    const id: HashId = await bookVisit(me, q, { chain: s.chain });
    t.log(`clinic: ${q.terms.service.title}${q.insurance ? ', with insurance' : ''}`);
    await deposited(place.node.party!, id, 'clinic');
    if (q.insurance) await deposited(phone, id, 'insurer');
    await t.pause(4, 8);
    if (t.r.chance(0.15)) { must(await cancelVisit(me, id), 'cancelled'); t.log('clinic: cancelled in time, free of charge'); return closed(phone, id); }
    const [door, hand] = proximityPair();
    must((await Promise.all([desk.checkIn(id, door), arrive(me, id, hand)]))[0], 'the patient came');
    await t.pause(6, 12);
    const seen = await desk.serve(id, { doctor: doctors.get(q.terms.service.specialty)!, summary: category === 'therapy' ? 'a common cold; rest and warm drinks' : 'one filling, no complications' });
    must(seen, 'served');
    await me.fetchDocuments(place.did, place.url);   // the record of the visit goes to the patient's own documents
    await t.pause(2, 5);
    must(await confirmVisit(me, id), 'confirmed');
    await closed(phone, id);
  } };
};
