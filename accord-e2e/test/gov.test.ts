// End-to-end scenarios of the "government services" sphere (ADR 0039, profile gov/v0): an extract is issued by itself after the fee; a permit
// requires documents from other agencies — the applicant presents them personally, only the needed fields; an act is revoked — the permit
// is revoked next, and whoever checked it learns at the same moment (a network event); the agency missed the deadline — the fee comes back;
// refusal with a reason.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import type { HashId, Document } from '../../accord-core/src/index.ts';
import type { Party, DealEvent } from '../../accord-chain/src/index.ts';
import type { Agent, Hit } from '../../accord-agent/src/index.ts';
import type { Agency } from '../../accord-node/examples/gov/agency-service.ts';
import type { GovService } from '../../accord-node/examples/gov/profile.ts';
import { quoteService, apply, collect, issuedDigest, onRevoked, checkPresented, appealRefusal, type CheckedService } from '../../accord-agent/examples/gov/apply.ts';
import { startGovWorld, CUR, type GovWorld } from '../src/gov-world.ts';

const DAY = 86_400_000;
const thb = (amount: number) => ({ amount, currency: CUR });
const extract: GovService = { code: 'business-extract', title: 'Extract from the company register', doc_type: 'gov.extract.business', fee: thb(100_00), term_ms: 20_000, ttl_ms: 90 * DAY, requires: [] };
const fireAct: GovService = { code: 'fire-inspection', title: 'Fire inspection of premises', doc_type: 'gov.act.fire', fee: thb(500_00), term_ms: 20_000, ttl_ms: 365 * DAY, requires: [] };
const permit: GovService = { code: 'food-permit', title: 'Food service permit', doc_type: 'gov.permit.food', fee: thb(1_000_00), term_ms: 20_000, ttl_ms: 365 * DAY,
  requires: [{ type: 'gov.extract.business', agency: 'business', fields: ['company'] }, { type: 'gov.act.fire', agency: 'fire', fields: ['premises', 'result'] }] };
const landExtract: GovService = { code: 'land-extract', title: 'Land plot extract', doc_type: 'gov.extract.land', fee: thb(200_00), term_ms: 8_000, ttl_ms: 90 * DAY, requires: [] };

let w: GovWorld, me: Agent, bank: Agent, dbd: Agency, fire: Agency, health: Agency, land: Agency;
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });
const closed = (p: Party, id: string) => p.deal(id)?.closed ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'closed');
const issued = (id: HashId) => issuedDigest(me, id) ? Promise.resolve() : when(me.party!, e => e.escrow === id && e.kind === 'fact' && !!issuedDigest(me, id)).then(() => undefined);
const bal = (p: Party) => p.wallet.balance(CUR);
async function balanceIs(p: Party, v: number, ms = 120_000) { await Promise.race([p.wallet.waitUntil(() => bal(p) === v), new Promise(r => setTimeout(r, ms))]); expect(bal(p)).toBe(v); }
const quiet = () => Promise.all([me.party!, dbd.node.party!, fire.node.party!, health.node.party!, land.node.party!].map(p => p.idle()));
const at = (a: Agency) => ({ author: a.did, url: a.node.config().public_url as string });
const q = (a: Agency, s: GovService) => quoteService(me, at(a), { service: s.code, agency: a.opts.kind, fee: s.fee });
/** Apply and wait for the issue (for an agency that issues at once). */
async function obtain(a: Agency, s: GovService) {
  const c = await q(a, s);
  const id = await apply(me, c, { chain: w.chain });
  if (!a.opts.auto) await a.issue(id);
  await issued(id);
  return { c, id, doc: await collect(me, c, id) };
}

beforeAll(async () => {
  w = await startGovWorld({ dir: new URL('../.test-data/gov/', import.meta.url).pathname });
  dbd = await w.addAgency('Department of Business Development', { kind: 'business', auto: true, services: [extract],
    compose: (_s, a) => ({ company: 'Kata Noodles Co., Ltd.', reg_no: '0835566012345', director_anchor: a.claims.anchor! }) });
  fire = await w.addAgency('Phuket Fire Department', { kind: 'fire', services: [fireAct],
    compose: () => ({ premises: 'Kata Rd 12, ground floor', result: 'passed', inspector: 'Lt. Somsak' }) });
  health = await w.addAgency('Phuket Provincial Health Office', { kind: 'health', auto: true, services: [permit],
    compose: (_s, a) => ({ company: a.documents['gov.extract.business']!.company!, premises: a.documents['gov.act.fire']!.premises!, kind: 'restaurant' }) });
  land = await w.addAgency('Phuket Land Office', { kind: 'land', services: [landExtract], compose: () => ({ parcel: '1234' }) });
  me = await w.addPerson('citizen', 100_000_00);
  bank = await w.addPerson('bank', 0);
}, 240_000);
afterAll(() => w?.stop());

describe('1. catalog', () => {
  test('health services in the region: the fee and the statutory deadline', async () => {
    const { hits } = await me.searchEverywhere({ schema: 'gov', type: 'gov.service', filters: [{ path: 'agency', op: 'eq', value: 'health' }] });
    expect(hits.map((h: Hit) => (h.record.body as { code: string }).code)).toEqual(['food-permit']);
    expect((hits[0]!.record.body as { requires: string }).requires).toBe('gov.extract.business, gov.act.fire');
  });
});

let permitDoc: Document, fireDocId: string, shown: Awaited<ReturnType<typeof checkPresented>>;
describe('2. certificates and a permit', () => {
  test('the extract is issued right after the fee: the citizen\'s document matches the digest in the network', async () => {
    await quiet();
    const m0 = bal(me.party!), a0 = bal(dbd.node.party!);
    const { doc } = await obtain(dbd, extract);
    expect(doc.document.type).toBe('gov.extract.business');
    await balanceIs(dbd.node.party!, a0 + 100_00);
    await balanceIs(me.party!, m0 - 100_00);
  });

  test('a permit without a fire inspection act — the agency does not accept the application, the fee is not charged', async () => {
    await quiet();
    const m0 = bal(me.party!);
    await expect(apply(me, await q(health, permit), { chain: w.chain })).rejects.toThrow('no document gov.act.fire');
    expect(bal(me.party!)).toBe(m0);
  });

  test('with the act — the permit is issued; the bank checked it: it sees only the fields shown', async () => {
    await quiet();
    const f = await obtain(fire, fireAct);
    fireDocId = f.doc.document.id;
    const p = await obtain(health, permit);
    permitDoc = p.doc.document;
    shown = await checkPresented(bank, me.documents.present(permitDoc.id, ['company', 'kind']), me.did, { type: 'gov.permit.food', agency: 'health', chain: w.chain });
    expect(shown.fields).toEqual({ company: 'Kata Noodles Co., Ltd.', kind: 'restaurant' });
  });
});

describe('3. revocation', () => {
  test('the fire service revoked the act — the permit is revoked next; the bank and the citizen learned at once, a repeated check is refused', async () => {
    const bankHeard = new Promise<string>(r => onRevoked(bank, () => [shown.document], (d, by) => r(`${d.type} ${by === health.did ? 'health' : by}`)));
    const mineHeard = new Promise<string[]>(r => { const got: string[] = []; onRevoked(me, () => me.documents.list().map(h => h.document), d => { got.push(d.type); if (got.length === 2) r(got.sort()); }); });
    expect((await fire.revoke(fireDocId, 'violation: the emergency exit is blocked')).ok).toBe(true);
    expect(await bankHeard).toBe('gov.permit.food health');
    expect(await mineHeard).toEqual(['gov.act.fire', 'gov.permit.food']);
    expect(health.isRevoked(permitDoc.id)).toBe(true);
    await expect(checkPresented(bank, me.documents.present(permitDoc.id, ['company']), me.did, { type: 'gov.permit.food', agency: 'health', chain: w.chain })).rejects.toThrow('revoked');
    await expect(apply(me, await q(health, permit), { chain: w.chain })).rejects.toThrow('revoked');
  });
});

describe('3b. a court annuls a document (ADR 0160)', () => {
  test('the agency does not revoke the act — the court of its jurisdiction does: everybody learns at once, the permit issued by it falls too; another authority cannot', async () => {
    await quiet();
    const act = await obtain(fire, fireAct), fresh = await obtain(health, permit);
    expect(act.doc.document.jurisdiction).toBe('TH');
    const show = () => checkPresented(bank, me.documents.present(act.doc.document.id, ['result']), me.did, { type: 'gov.act.fire', agency: 'fire', chain: w.chain });
    expect((await show()).fields.result).toBe('passed');
    await expect(w.authority.annul(act.doc.document, 'A-1')).rejects.toThrow('not a court');
    const { jurisdiction: _, ...without } = act.doc.document;
    await expect(w.judge.annul(without as Document, 'A-1')).rejects.toThrow('signature');       // the jurisdiction is signed
    const heard = new Promise<string[]>(r => { const got: string[] = []; onRevoked(bank, () => [act.doc.document, fresh.doc.document], (d, by) => { got.push(`${d.type} ${by === w.judge.did ? 'court' : by === health.did ? 'health' : by}`); if (got.length === 2) r(got.sort()); }); });
    await w.judge.annul(act.doc.document, 'A-1');
    expect(await heard).toEqual(['gov.act.fire court', 'gov.permit.food health']);
    await expect(show()).rejects.toThrow('revoked');
    expect((await w.judge.node.log.list()).filter(r => r.type === 'court.annulled').map(r => (r.body as { case: string }).case)).toEqual(['A-1']);
  });
});

describe('4. deadlines and refusal', () => {
  test('the agency missed the statutory deadline — the fee came back by itself, there is no document', async () => {
    await quiet();
    const m0 = bal(me.party!), l0 = bal(land.node.party!);
    const id = await apply(me, await q(land, landExtract), { chain: w.chain });
    await closed(me.party!, id);
    expect(issuedDigest(me, id)).toBeNull();
    await balanceIs(me.party!, m0);
    await balanceIs(land.node.party!, l0);
  });

  test('the inspection failed — refusal with a reason, the fee came back', async () => {
    await quiet();
    const m0 = bal(me.party!);
    const c: CheckedService = await q(fire, fireAct);
    const paid = when(fire.node.party!, e => e.kind === 'line');
    const id = await apply(me, c, { chain: w.chain });
    expect((await paid).escrow).toBe(id);
    expect((await fire.refuse(id, 'no fire extinguishers in the kitchen')).ok).toBe(true);
    await closed(me.party!, id);
    await balanceIs(me.party!, m0);
  });
});

describe('5. appealing a refusal', () => {
  const taxCert: GovService = { code: 'tax-residence', title: 'Certificate of tax residence', doc_type: 'gov.cert.tax_residence', fee: thb(300_00), term_ms: 40_000, ttl_ms: 365 * DAY, requires: [] };
  const rules = { appeal_ms: 4_000, court_ms: 20_000, redo_ms: 10_000 };
  let tax: Agency, court: Awaited<ReturnType<GovWorld['addCourt']>>;
  beforeAll(async () => {
    court = await w.addCourt('Phuket Administrative Court', rules);
    tax = await w.addAgency('Phuket Revenue Office', { kind: 'tax', court, services: [taxCert], compose: (_s, a) => ({ resident: true, year: 2026, anchor: a.claims.anchor! }) });
  });
  /** Application to the tax agency (with a court in the agreement), the fee is locked, the agency refused. */
  async function refused(reason: string) {
    await quiet(); await tax.node.party!.idle();
    const c = await q(tax, taxCert);
    expect(c.court?.terms.rules).toEqual(rules);
    const paid = when(tax.node.party!, e => e.kind === 'line');
    const id = await apply(me, c, { chain: w.chain });
    expect((await paid).escrow).toBe(id);
    const heard = when(me.party!, e => e.escrow === id && e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'refused');
    expect((await tax.refuse(id, reason)).ok).toBe(true);
    await heard;
    return { c, id };
  }

  test('the refusal was not appealed in time — the fee came back when the appeal period ended', async () => {
    const m0 = bal(me.party!);
    const { id } = await refused('no entry data');
    const t0 = Date.now();
    await closed(me.party!, id);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(rules.appeal_ms - 1_000);
    await balanceIs(me.party!, m0);
  });

  test('appeal — the court annulled the refusal — the agency issued the certificate by the decision, the fee goes to the agency', async () => {
    const m0 = bal(me.party!), t0 = bal(tax.node.party!);
    const { c, id } = await refused('no entry data');
    const r = await appealRefusal(me, id, c, 'entry is confirmed by a stamp and a border service record');
    expect(r.accepted).toBe(true);
    expect(court.case(id)?.refusal).toBe('no entry data');
    await new Promise(res => setTimeout(res, rules.appeal_ms + 1_000));    // the appeal period has passed — but an appeal was filed, the fee waits
    expect(me.party!.deal(id)!.closed).toBe(false);
    expect((await court.annul(id, 'refusal without checking the border service data')).ok).toBe(true);
    await issued(id);
    const doc = await collect(me, c, id);
    expect(doc.document.type).toBe('gov.cert.tax_residence');
    await balanceIs(tax.node.party!, t0 + 300_00);
    await balanceIs(me.party!, m0 - 300_00);
  });

  test('appeal — the court upheld the refusal — the fee came back', async () => {
    const m0 = bal(me.party!);
    const { c, id } = await refused('the applicant is not a resident: less than 180 days');
    await appealRefusal(me, id, c, 'the wrong dates were counted');
    const cl = closed(me.party!, id);
    expect((await court.uphold(id, 'the days were counted correctly')).ok).toBe(true);
    await cl;
    expect(issuedDigest(me, id)).toBeNull();
    await balanceIs(me.party!, m0);
  });
});
