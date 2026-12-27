// Сквозные сценарии сферы «госуслуги» (ADR 0039, профиль gov/v0): выписка выдаётся сама после пошлины; разрешение
// требует документов других ведомств — заявитель предъявляет их сам, только нужные поля; акт отозван — разрешение
// отзывается следом, проверяющий узнаёт в тот же момент (событие сети); ведомство не уложилось в срок — пошлина назад;
// отказ с причиной.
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
const extract: GovService = { code: 'business-extract', title: 'Выписка из реестра компаний', doc_type: 'gov.extract.business', fee: thb(100_00), term_ms: 20_000, ttl_ms: 90 * DAY, requires: [] };
const fireAct: GovService = { code: 'fire-inspection', title: 'Пожарная проверка помещения', doc_type: 'gov.act.fire', fee: thb(500_00), term_ms: 20_000, ttl_ms: 365 * DAY, requires: [] };
const permit: GovService = { code: 'food-permit', title: 'Разрешение на общепит', doc_type: 'gov.permit.food', fee: thb(1_000_00), term_ms: 20_000, ttl_ms: 365 * DAY,
  requires: [{ type: 'gov.extract.business', agency: 'business', fields: ['company'] }, { type: 'gov.act.fire', agency: 'fire', fields: ['premises', 'result'] }] };
const landExtract: GovService = { code: 'land-extract', title: 'Выписка о земельном участке', doc_type: 'gov.extract.land', fee: thb(200_00), term_ms: 8_000, ttl_ms: 90 * DAY, requires: [] };

let w: GovWorld, me: Agent, bank: Agent, dbd: Agency, fire: Agency, health: Agency, land: Agency;
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });
const closed = (p: Party, id: string) => p.deal(id)?.closed ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'closed');
const issued = (id: HashId) => issuedDigest(me, id) ? Promise.resolve() : when(me.party!, e => e.escrow === id && e.kind === 'fact' && !!issuedDigest(me, id)).then(() => undefined);
const bal = (p: Party) => p.wallet.balance(CUR);
async function balanceIs(p: Party, v: number, ms = 120_000) { await Promise.race([p.wallet.waitUntil(() => bal(p) === v), new Promise(r => setTimeout(r, ms))]); expect(bal(p)).toBe(v); }
const quiet = () => Promise.all([me.party!, dbd.node.party!, fire.node.party!, health.node.party!, land.node.party!].map(p => p.idle()));
const at = (a: Agency) => ({ author: a.did, url: a.node.config().public_url as string });
const q = (a: Agency, s: GovService) => quoteService(me, at(a), { service: s.code, agency: a.opts.kind, fee: s.fee });
/** Подать и дождаться выдачи (для ведомства с выдачей сразу). */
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

describe('1. каталог', () => {
  test('услуги здравоохранения в регионе: пошлина и срок по закону', async () => {
    const { hits } = await me.searchEverywhere({ schema: 'gov', type: 'gov.service', filters: [{ path: 'agency', op: 'eq', value: 'health' }] });
    expect(hits.map((h: Hit) => (h.record.body as { code: string }).code)).toEqual(['food-permit']);
    expect((hits[0]!.record.body as { requires: string }).requires).toBe('gov.extract.business, gov.act.fire');
  });
});

let permitDoc: Document, fireDocId: string, shown: Awaited<ReturnType<typeof checkPresented>>;
describe('2. справки и разрешение', () => {
  test('выписка выдана сразу после пошлины: документ у гражданина совпадает с отпечатком в сети', async () => {
    await quiet();
    const m0 = bal(me.party!), a0 = bal(dbd.node.party!);
    const { doc } = await obtain(dbd, extract);
    expect(doc.document.type).toBe('gov.extract.business');
    await balanceIs(dbd.node.party!, a0 + 100_00);
    await balanceIs(me.party!, m0 - 100_00);
  });

  test('разрешение без акта пожарной проверки — ведомство не принимает заявление, пошлина не списана', async () => {
    await quiet();
    const m0 = bal(me.party!);
    await expect(apply(me, await q(health, permit), { chain: w.chain })).rejects.toThrow('нет документа gov.act.fire');
    expect(bal(me.party!)).toBe(m0);
  });

  test('с актом — разрешение выдано; банк проверил его: видит только показанные поля', async () => {
    await quiet();
    const f = await obtain(fire, fireAct);
    fireDocId = f.doc.document.id;
    const p = await obtain(health, permit);
    permitDoc = p.doc.document;
    shown = await checkPresented(bank, me.documents.present(permitDoc.id, ['company', 'kind']), me.did, { type: 'gov.permit.food', agency: 'health', chainUrl: w.chain.url });
    expect(shown.fields).toEqual({ company: 'Kata Noodles Co., Ltd.', kind: 'restaurant' });
  });
});

describe('3. отзыв', () => {
  test('пожарные отозвали акт — разрешение отозвано следом; банк и гражданин узнали сразу, повторная проверка — отказ', async () => {
    const bankHeard = new Promise<string>(r => onRevoked(bank, () => [shown.document], (d, by) => r(`${d.type} ${by === health.did ? 'health' : by}`)));
    const mineHeard = new Promise<string[]>(r => { const got: string[] = []; onRevoked(me, () => me.documents.list().map(h => h.document), d => { got.push(d.type); if (got.length === 2) r(got.sort()); }); });
    expect((await fire.revoke(fireDocId, 'нарушение: заблокирован запасной выход')).ok).toBe(true);
    expect(await bankHeard).toBe('gov.permit.food health');
    expect(await mineHeard).toEqual(['gov.act.fire', 'gov.permit.food']);
    expect(health.isRevoked(permitDoc.id)).toBe(true);
    await expect(checkPresented(bank, me.documents.present(permitDoc.id, ['company']), me.did, { type: 'gov.permit.food', agency: 'health', chainUrl: w.chain.url })).rejects.toThrow('отозван');
    await expect(apply(me, await q(health, permit), { chain: w.chain })).rejects.toThrow('отозван');
  });
});

describe('4. сроки и отказ', () => {
  test('ведомство не уложилось в срок по закону — пошлина вернулась сама, документа нет', async () => {
    await quiet();
    const m0 = bal(me.party!), l0 = bal(land.node.party!);
    const id = await apply(me, await q(land, landExtract), { chain: w.chain });
    await closed(me.party!, id);
    expect(issuedDigest(me, id)).toBeNull();
    await balanceIs(me.party!, m0);
    await balanceIs(land.node.party!, l0);
  });

  test('проверка не пройдена — отказ с причиной, пошлина вернулась', async () => {
    await quiet();
    const m0 = bal(me.party!);
    const c: CheckedService = await q(fire, fireAct);
    const paid = when(fire.node.party!, e => e.kind === 'line');
    const id = await apply(me, c, { chain: w.chain });
    expect((await paid).escrow).toBe(id);
    expect((await fire.refuse(id, 'нет огнетушителей на кухне')).ok).toBe(true);
    await closed(me.party!, id);
    await balanceIs(me.party!, m0);
  });
});

describe('5. обжалование отказа', () => {
  const taxCert: GovService = { code: 'tax-residence', title: 'Справка о налоговом резидентстве', doc_type: 'gov.cert.tax_residence', fee: thb(300_00), term_ms: 40_000, ttl_ms: 365 * DAY, requires: [] };
  const rules = { appeal_ms: 4_000, court_ms: 20_000, redo_ms: 10_000 };
  let tax: Agency, court: Awaited<ReturnType<GovWorld['addCourt']>>;
  beforeAll(async () => {
    court = await w.addCourt('Phuket Administrative Court', rules);
    tax = await w.addAgency('Phuket Revenue Office', { kind: 'tax', court, services: [taxCert], compose: (_s, a) => ({ resident: true, year: 2026, anchor: a.claims.anchor! }) });
  });
  /** Заявление в налоговую (с судом в соглашении), пошлина заблокирована, ведомство отказало. */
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

  test('отказ не обжалован в срок — пошлина вернулась, когда срок жалобы прошёл', async () => {
    const m0 = bal(me.party!);
    const { id } = await refused('нет данных о въезде');
    const t0 = Date.now();
    await closed(me.party!, id);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(rules.appeal_ms - 1_000);
    await balanceIs(me.party!, m0);
  });

  test('жалоба — суд отменил отказ — ведомство выдало справку по решению, пошлина ведомству', async () => {
    const m0 = bal(me.party!), t0 = bal(tax.node.party!);
    const { c, id } = await refused('нет данных о въезде');
    const r = await appealRefusal(me, id, c, 'въезд подтверждён штампом и записью пограничной службы');
    expect(r.accepted).toBe(true);
    expect(court.case(id)?.refusal).toBe('нет данных о въезде');
    await new Promise(res => setTimeout(res, rules.appeal_ms + 1_000));    // срок жалобы прошёл — но жалоба подана, пошлина ждёт
    expect(me.party!.deal(id)!.closed).toBe(false);
    expect((await court.annul(id, 'отказ без проверки данных пограничной службы')).ok).toBe(true);
    await issued(id);
    const doc = await collect(me, c, id);
    expect(doc.document.type).toBe('gov.cert.tax_residence');
    await balanceIs(tax.node.party!, t0 + 300_00);
    await balanceIs(me.party!, m0 - 300_00);
  });

  test('жалоба — суд оставил отказ в силе — пошлина вернулась', async () => {
    const m0 = bal(me.party!);
    const { c, id } = await refused('заявитель — не резидент: меньше 180 дней');
    await appealRefusal(me, id, c, 'считали не по тем датам');
    const cl = closed(me.party!, id);
    expect((await court.uphold(id, 'дни посчитаны верно')).ok).toBe(true);
    await cl;
    expect(issuedDigest(me, id)).toBeNull();
    await balanceIs(me.party!, m0);
  });
});
