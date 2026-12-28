// End-to-end "pharmacy and medical file" scenarios (ADR 0014): documents held by the holder — the doctor's signature and the clinic's "on top",
// selective disclosure, use of a prescription in the network (once or N times with an interval), shop items sold "against a document".
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyDocument, draftDocument, signDocument, useTag, proximityPair, type HashId, type Json, type Document } from '../../accord-core/src/index.ts';
import { documentUses } from '../../accord-chain/src/index.ts';
import { Agent, type QueryTemplate } from '../../accord-agent/src/index.ts';
import { buy } from '../../accord-agent/examples/commerce/buy.ts';
import { handOut, dealDocuments } from '../../accord-node/examples/shop/shop-service.ts';
import { startHealthWorld, type HealthWorld } from '../src/health-world.ts';
import { REPO } from '../src/world.ts';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const order = JSON.parse(readFileSync(join(REPO('accord-agent'), 'examples/commerce/order.json'), 'utf8'));
const policy = { confirm_ms: 2000, handover_ms: 8000, pickup_ms: 10_000 };
const DAY = 86_400_000;
const drug = (inn: string, category = 'pharmacy.rx'): QueryTemplate => ({ schema: 'goods', type: 'commerce.listing', filters: [{ path: 'category', op: 'eq', value: category }, { path: 'variants.attributes.inn', op: 'eq', value: inn }] });
const amoxicillin = { inn: 'amoxicillin', form: 'capsules', dose: '500 mg' };
const metformin = { inn: 'metformin', form: 'tablets', dose: '850 mg' };
/** What the pharmacy needs from the prescription: the drug and the quantity. Not the diagnosis or the name. */
const RX_FIELDS = ['inn', 'form', 'dose', 'quantity'];

let w: HealthWorld;
const logs: string[] = [];
const extra: Agent[] = [];
const pharmacyQuoted = () => logs.filter(l => l.includes('Pharmacy') || l.includes('prescription') || l.includes('document'));
const pickup = (query: QueryTemplate, docs: ReturnType<Agent['documents']['present']>[] = []) =>
  buy(w.agent, { query, quantity: 1, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters, policy, fulfillment: 'pickup', ...(docs.length ? { documents: docs } : {}), log: s => logs.push(s) });
/** Hand out at the counter: a meeting with the buyer's phone over the near channel, the pharmacy records the use of the prescription in the network and writes "collected". */
async function dispense(id: HashId) {
  await w.pharmacy.node.fact(id, 'ready');
  const [counter, phone] = proximityPair();
  const [r] = await Promise.all([handOut(w.pharmacy.node, id, counter), w.agent.answerMeeting(phone, q => q.escrow === id)]);
  return r;
}
/** A prescription to the patient from a doctor: the clinic issues it, the agent fetches its documents. */
async function prescribe(doctorName: string, fields: Record<string, Json>, uses = { count: 1, interval_ms: 0 }) {
  const doctor = await w.doctor(doctorName);
  const held = w.clinic.issue({ doctor, holder: w.agent.did, type: 'health.rx', fields, ttlMs: 30 * DAY, uses });
  expect(await w.agent.fetchDocuments(w.clinic.node.did, w.clinicUrl)).toBe(1);
  return { doctor, id: held.document.id, doc: held.document };
}

beforeAll(async () => { w = await startHealthWorld({ dir: new URL('../.test-data/health/', import.meta.url).pathname, policy }); }, 180_000);
afterAll(() => { for (const a of extra) a.close(); w?.stop(); });

describe('1. documents held by the holder', () => {
  test('prescription: the doctor\'s signature, the clinic\'s on top; the patient fetches their documents, sealed for them', async () => {
    const { doctor, id, doc } = await prescribe('Ivanova A. A.', { ...amoxicillin, quantity: 1, diagnosis: 'acute pharyngitis', patient_name: 'Test Testov', instructions: '1 capsule 3 times a day, 7 days' });
    const v = verifyDocument(doc);
    expect(v.ok && v.signers).toEqual([doctor.keys.did, w.clinic.node.did]);
    expect(doc.schema).toBe(w.clinic.schemaId as never);              // the format is the clinic's schema, not the core's
    expect(w.agent.documents.fields(id).diagnosis).toBe('acute pharyngitis');
    // change anything — the signatures do not match; remove the clinic — the doctor's signature stays, but the pharmacy's rule does not pass
    expect(verifyDocument({ ...doc, uses: { count: 9, interval_ms: 0 } }).ok).toBe(false);
    expect(verifyDocument({ ...doc, sigs: [doc.sigs[1]!, doc.sigs[0]!] }).ok).toBe(false);
    // a repeated request brings nothing new; a document that does not follow the clinic's schema is not issued
    expect(await w.agent.fetchDocuments(w.clinic.node.did, w.clinicUrl)).toBe(0);
    expect(() => w.clinic.issue({ doctor, holder: w.agent.did, type: 'health.rx', fields: { inn: 'x' }, ttlMs: DAY })).toThrow(/schema/);
  });

  test('a medical file record without uses (an allergy) — held by the patient; it can be shown one field at a time', async () => {
    const doctor = await w.doctor('Petrov P. P.');
    w.clinic.issue({ doctor, holder: w.agent.did, type: 'health.allergy', fields: { substance: 'penicillin', reaction: 'hives' }, ttlMs: 365 * DAY });
    await w.agent.fetchDocuments(w.clinic.node.did, w.clinicUrl);
    const allergy = w.agent.documents.list('health.allergy')[0]!;
    expect(allergy.document.uses).toBeNull();
    const shown = w.agent.documents.present(allergy.document.id, ['substance']);
    expect(shown.disclosures.map(d => d.name)).toEqual(['substance']);
  });
});

describe('2. pharmacy', () => {
  test('without a prescription — like an ordinary shop', async () => {
    const r = await pickup(drug('paracetamol', 'pharmacy.otc'));
    expect(r.ok).toBe(true);
    expect(w.agent.deals.agreement(r.agreementId as HashId)!.offer.roles.seller).toBe(w.pharmacy.node.did);
  });

  test('a prescription item without a prescription — refusal; with one — sells, sees the drug but not the diagnosis; records the use in the network when handing out', async () => {
    logs.length = 0;
    await expect(pickup(drug('amoxicillin'))).rejects.toThrow(/pickup near you/);
    expect(pharmacyQuoted().some(l => l.includes('document health.rx is required'))).toBe(true);
    const rx = w.agent.documents.list('health.rx').find(h => h.document.uses?.count === 1)!;
    const shown = w.agent.documents.present(rx.document.id, RX_FIELDS);
    expect(shown.disclosures.some(d => d.name === 'diagnosis' || d.name === 'patient_name')).toBe(false);
    const r = await pickup(drug('amoxicillin'), [shown]);
    expect(r.ok).toBe(true);
    const id = r.agreementId as HashId;
    expect(dealDocuments(w.pharmacy.node, id).map(d => d.id)).toEqual([rx.document.id]);
    // before the handout the prescription is unused; handed out — used, the network has only a tag
    expect((await documentUses(w.chain.url, [useTag(rx.document, 0)]))[useTag(rx.document, 0)]).toBeNull();
    expect((await dispense(id)).ok).toBe(true);
    const used = (await documentUses(w.chain.url, [useTag(rx.document, 0)]))[useTag(rx.document, 0)];
    expect(used?.by).toBe(w.pharmacy.node.did);
    expect(JSON.stringify(w.chainNode.state.uses)).not.toContain(rx.document.id);
  });

  test('the same prescription again — the pharmacy does not sell, and the network does not accept a second use', async () => {
    const rx = w.agent.documents.list('health.rx').find(h => h.document.uses?.count === 1)!;
    logs.length = 0;
    await expect(pickup(drug('amoxicillin'), [w.agent.documents.present(rx.document.id, RX_FIELDS)])).rejects.toThrow();
    expect(pharmacyQuoted().some(l => l.includes('already fully used'))).toBe(true);
    const again = await w.pharmacy.node.useDocument(rx.document);
    expect(again.ok).toBe(false);
  });

  test('repeat prescription: 2 handouts, no more often than the interval — neither the pharmacy nor the network allows it early', async () => {
    const interval = 6000;
    const { id } = await prescribe('Sidorova S. S.', { ...metformin, quantity: 1, diagnosis: 'type 2 diabetes' }, { count: 2, interval_ms: interval });
    const show = () => [w.agent.documents.present(id, RX_FIELDS)];
    const r1 = await pickup(drug('metformin'), show());
    expect((await dispense(r1.agreementId as HashId)).ok).toBe(true);
    const firstAt = Date.now();
    logs.length = 0;
    await expect(pickup(drug('metformin'), show())).rejects.toThrow();
    expect(pharmacyQuoted().some(l => l.includes('no earlier than'))).toBe(true);
    // and bypassing the pharmacy: the network itself does not accept a use before the interval has passed
    const early = await w.pharmacy.node.useDocument(w.agent.documents.get(id)!.document);
    expect(early.ok).toBe(false);
    expect(early.error).toMatch(/too early/);
    await sleep(interval - (Date.now() - firstAt) + 1500);   // the interval from the prescription: the person came back a month later
    const r2 = await pickup(drug('metformin'), show());
    expect((await dispense(r2.agreementId as HashId)).ok).toBe(true);
    await expect(pickup(drug('metformin'), show())).rejects.toThrow();   // no handouts left
  }, 120_000);

  test('someone else\'s prescription: only its holder can present a document', async () => {
    const other = await Agent.init(new URL('../.test-data/health/other/', import.meta.url).pathname);
    extra.push(other);
    const { id } = await prescribe('Kuznetsov K. K.', { ...amoxicillin, quantity: 1 });
    const stolen = w.agent.documents.present(id, RX_FIELDS);
    const item = { product_code: 'amoxicillin-500-16', sku: 'amoxicillin-500-16', quantity: 1 };
    await expect(other.deals.requestQuote(w.pharmacy.node.did, w.pharmacy.url, { items: [item], fulfillment: 'pickup', documents: [stolen] as unknown as Json })).rejects.toThrow(/not presented by its holder/);
  });

  test('signed only by the doctor, without the clinic — the pharmacy does not accept it; nor a quantity larger than in the prescription', async () => {
    const doctor = await w.doctor('Smirnov S. S.');
    const { document, disclosures } = draftDocument({ type: 'health.rx', holder: w.agent.did, fields: { ...amoxicillin, quantity: 1 }, ttlMs: DAY, uses: { count: 1, interval_ms: 0 } });
    const onlyDoctor: Document = signDocument(doctor.keys, document);
    expect(w.agent.documents.add([{ document: onlyDoctor, disclosures, signers: [doctor.passport] }])).toBe(1);
    const item = (q: number) => ({ product_code: 'amoxicillin-500-16', sku: 'amoxicillin-500-16', quantity: q });
    await expect(w.agent.deals.requestQuote(w.pharmacy.node.did, w.pharmacy.url, { items: [item(1)], fulfillment: 'pickup', documents: [w.agent.documents.present(onlyDoctor.id, RX_FIELDS)] as unknown as Json })).rejects.toThrow(/clinic/);
    const { id } = await prescribe('Smirnova E. E.', { ...amoxicillin, quantity: 1 });
    await expect(w.agent.deals.requestQuote(w.pharmacy.node.did, w.pharmacy.url, { items: [item(3)], fulfillment: 'pickup', documents: [w.agent.documents.present(id, RX_FIELDS)] as unknown as Json })).rejects.toThrow(/less than/);
  });

  test('the doctor\'s license was revoked — the pharmacy stops selling by their prescriptions at once', async () => {
    const { doctor, id } = await prescribe('Volkov V. V.', { ...amoxicillin, quantity: 1 });
    const item = { product_code: 'amoxicillin-500-16', sku: 'amoxicillin-500-16', quantity: 1 };
    const ask = () => w.agent.deals.requestQuote(w.pharmacy.node.did, w.pharmacy.url, { items: [item], fulfillment: 'pickup', documents: [w.agent.documents.present(id, RX_FIELDS)] as unknown as Json });
    expect((await ask()).issuer).toBe(w.pharmacy.node.did);
    const seen = new Promise<void>(res => { const off = w.pharmacyFeed.onChange(() => { if (w.pharmacyFeed.view.isCredentialRevoked(w.registry.did, doctor.credentialId)) { off(); res(); } }); });
    await w.registry.revoke(doctor.credentialId, 'license revoked');
    await seen;                                                  // the revocation arrived by subscription, without polling
    await expect(ask()).rejects.toThrow(/revoked/);
  });
});
