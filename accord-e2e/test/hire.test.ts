// Сквозные сценарии сферы «наём» (ADR 0040, профиль hire/v0): диплом и лицензия — пачками копий на одноразовые ключи;
// отклик каждому работодателю — своей копией, своим ключом и только нужными полями: сложив всё полученное, два
// работодателя не свяжут кандидата; «фабрика дипломов» без права не проходит; копии кончились — агент берёт новые;
// перепослать чужой отклик нельзя; при найме человек привязывает отклик к себе; отзыв лицензии — событие сети.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import type { Did, Json } from '../../accord-core/src/index.ts';
import type { Agent, Hit } from '../../accord-agent/src/index.ts';
import type { Issuer } from '../../accord-node/examples/hire/issuer-service.ts';
import type { Employer } from '../../accord-node/examples/hire/employer-service.ts';
import { DOC, type Vacancy } from '../../accord-node/examples/hire/profile.ts';
import { collectCopies, freshKeys, applyTo, jobOffer, acceptJob, takeReference } from '../../accord-agent/examples/hire/candidate.ts';
import { startHireWorld, CUR, type HireWorld } from '../src/hire-world.ts';

const DAY = 86_400_000;
const thb = (amount: number) => ({ amount, currency: CUR });
const nurse = (code: string, lat_e6: number): Vacancy => ({ code, title: 'Registered nurse', field: 'nursing', salary_from: thb(35_000_00), location: { lat_e6, lon_e6: 98_300_000 }, remote: false,
  requires: [{ type: DOC.diploma, fields: ['degree', 'field'], match: { field: 'nursing' } }, { type: DOC.license, fields: ['profession', 'status'], match: { profession: 'registered nurse', status: 'active' } }] });
const at = (x: { did: Did; url: string }) => ({ did: x.did, url: x.url });

let w: HireWorld, ann: Agent, mill_user: Agent, uni: Issuer & { url: string }, council: Issuer & { url: string }, mill: Issuer & { url: string };
let bangkokH: Employer & { url: string }, vachira: Employer & { url: string }, mission: Employer & { url: string };
beforeAll(async () => {
  w = await startHireWorld({ dir: new URL('../.test-data/hire/', import.meta.url).pathname });
  uni = await w.addIssuer('Prince of Songkla University', ['education']);
  council = await w.addIssuer('Thailand Nursing and Midwifery Council', ['licensing']);
  mill = await w.addIssuer('Global Online Degrees Ltd.', []);
  const salary = () => thb(42_000_00);
  bangkokH = await w.addEmployer('Bangkok Hospital Phuket', { industry: 'health', vacancies: [nurse('bhp-rn', 7_890_000)], salary });
  vachira = await w.addEmployer('Vachira Phuket Hospital', { industry: 'health', vacancies: [nurse('vph-rn', 7_880_000)], salary });
  mission = await w.addEmployer('Mission Hospital Phuket', { industry: 'health', vacancies: [nurse('mhp-rn', 7_900_000)], salary });
  ann = await w.addCandidate('ann');
  mill_user = await w.addCandidate('bob');
  // документы выдаются человеку пачкой по 2 копии на его одноразовые ключи
  uni.issue(ann.did, DOC.diploma, { degree: 'BSc', field: 'nursing', grade: '3.6', student_no: 'PSU-6201234' }, 5 * 365 * DAY, freshKeys(ann, 2));
  council.issue(ann.did, DOC.license, { profession: 'registered nurse', status: 'active', license_no: 'RN-561234' }, 365 * DAY, freshKeys(ann, 2));
  mill.issue(mill_user.did, DOC.diploma, { degree: 'BSc', field: 'nursing' }, 5 * 365 * DAY, freshKeys(mill_user, 2));
  council.issue(mill_user.did, DOC.license, { profession: 'registered nurse', status: 'active', license_no: 'RN-570000' }, 365 * DAY, freshKeys(mill_user, 2));
  await collectCopies(ann, at(uni), DOC.diploma); await collectCopies(ann, at(council), DOC.license);
  await collectCopies(mill_user, at(mill), DOC.diploma); await collectCopies(mill_user, at(council), DOC.license);
}, 240_000);
afterAll(() => w?.stop());

const vac = (e: Employer) => e.o.vacancies[0]!;
/** Все строки длиной от 8 символов во всём, что получил работодатель, кроме паспортов выдавших (они публичны и одни на всех). */
const tokens = (x: unknown) => new Set(JSON.stringify(x, (k, v) => k === 'signers' ? undefined : v).match(/"[^"]{8,}"/g) ?? []);

describe('1. каталог и документы', () => {
  test('вакансии медсестёр в каталоге: какие документы и поля нужны', async () => {
    const { hits } = await ann.searchEverywhere({ schema: 'jobs', type: 'jobs.vacancy', filters: [{ path: 'field', op: 'eq', value: 'nursing' }] });
    expect(hits.map((h: Hit) => (h.record.body as { code: string }).code).sort()).toEqual(['bhp-rn', 'mhp-rn', 'vph-rn']);
    expect((hits[0]!.record.body as { requires: string }).requires).toContain('hire.license(profession, status)');
  });
  test('у кандидата — по две копии каждого документа, каждая на свой ключ, ни одна не на его did', () => {
    const d = ann.documents.list(DOC.diploma), l = ann.documents.list(DOC.license);
    expect([d.length, l.length]).toEqual([2, 2]);
    const holders = [...d, ...l].map(h => h.document.holder);
    expect(new Set(holders).size).toBe(4);
    expect(holders).not.toContain(ann.did);
  });
});

let appA: Did, appB: Did, contract: import('../../accord-core/src/index.ts').HashId;
describe('2. несвязываемые отклики', () => {
  test('два работодателя: оба взяли в шорт-лист, а сложив всё полученное, не видят общего, кроме раскрытых полей и выдавших', async () => {
    appA = (await applyTo(ann, at(bangkokH), vac(bangkokH))).application;
    appB = (await applyTo(ann, at(vachira), vac(vachira))).application;
    const [a, b] = [bangkokH.applications()[0]!, vachira.applications()[0]!];
    expect([a.status, b.status]).toEqual(['shortlisted', 'shortlisted']);
    expect(a.fields[DOC.license]).toEqual({ profession: 'registered nurse', status: 'active' });   // ни номера лицензии, ни зачётки
    expect(appA).not.toBe(appB);
    const public_ = new Set([uni.did, council.did].map(x => JSON.stringify(x)));
    const common = [...tokens(a.raw)].filter(t => tokens(b.raw).has(t) && !public_.has(t)
      && !/^"(hire\.|registered nurse|nursing|presentation|disclosures|document|signers|transfers|expires_at|issued_at|profession)/.test(t) && !/^"\d{4}-/.test(t));
    expect(common).toEqual([]);
    for (const x of [a.raw, b.raw]) { expect(JSON.stringify(x)).not.toContain(ann.did); expect(JSON.stringify(x)).not.toContain('RN-561234'); }
  });
  test('копии кончились — для третьего работодателя агент сам берёт у выдавших новые на новые ключи', async () => {
    expect((await applyTo(ann, at(mission), vac(mission))).status).toBe('shortlisted');
    expect(ann.documents.list(DOC.diploma).length).toBe(5);
    expect(ann.documents.list(DOC.license).length).toBe(5);
  });
  test('работодатель перепосылает чужой отклик другому от своего ключа — не принимают: код владения выписан не ему', async () => {
    const { request, createEnvelope, HttpChannel, generateKeyPair } = await import('../../accord-core/src/index.ts');
    const k = generateKeyPair();
    const replay = { ...(bangkokH.applications()[0]!.raw as Record<string, Json>), vacancy: 'vph-rn' };
    await expect(request(new HttpChannel(vachira.url), k, createEnvelope(k, { to: vachira.did, type: 'hire.apply', body: replay }), 'hire.apply')).rejects.toThrow(/не вам|другой вызов/);
  });
  test('диплом «фабрики» без права выдавать — отклик не принимают', async () => {
    await expect(applyTo(mill_user, at(bangkokH), vac(bangkokH))).rejects.toThrow('не вправе');
  });
});

describe('3. найм и отзыв', () => {
  test('предложение — только автору отклика: человек привязывает к себе ключ отклика; зарплата видна двоим; договор с паспортом', async () => {
    await expect(jobOffer(mill_user, at(bangkokH), 'bhp-rn')).rejects.toThrow('нет в шорт-листе');
    const o = await jobOffer(ann, at(bangkokH), 'bhp-rn');
    expect(o.salary).toEqual(thb(42_000_00));
    expect(JSON.stringify(o.terms.salary)).not.toContain('4200000');
    contract = await acceptJob(ann, at(bangkokH), o);
    expect(bangkokH.applications().find(a => a.applicant === appA)!.status).toBe('hired');
    expect(vachira.applications()[0]!.status).toBe('shortlisted');   // другой так и не знает, кто это был
  });
  test('совет приостановил лицензию: работодатель узнал по событию сети; новый отклик с ней не принимают, новые копии не дают', async () => {
    const heard = new Promise<string>(r => bangkokH.onRevoked((a, d) => r(`${a.applicant}:${d.type}`)));
    expect((await council.revoke(ann.did, DOC.license, 'нарушение')).ok).toBe(true);
    expect(await heard).toBe(`${appA}:${DOC.license}`);
    const other = nurse('vph-rn2', 7_880_000);
    vachira.o.vacancies.push(other);
    await expect(applyTo(ann, at(vachira), other)).rejects.toThrow(/отозван|не выдавался/);
  });
});

describe('4. записи о прежней работе', () => {
  const senior: Vacancy = { code: 'mhp-senior', title: 'Senior nurse', field: 'nursing', salary_from: thb(50_000_00), location: { lat_e6: 7_900_000, lon_e6: 98_300_000 }, remote: false,
    requires: [{ type: DOC.reference, fields: ['position', 'field', 'from', 'to'], match: { field: 'nursing' } }] };

  test('в запись нельзя писать ничего сверх профиля: причину ухода, оценки — работодатель не может составить такой черновик', () => {
    expect(() => bangkokH.endEmployment(ann.did, { to: '2027-11-30', extra: { reason: 'опаздывала', rating: '3/5' } })).toThrow('нельзя писать «reason»');
  });

  test('должность в черновике не как в договоре — работник не соглашается, записи нет', async () => {
    bangkokH.endEmployment(ann.did, { to: '2027-11-30', position: 'Nurse assistant' });
    await expect(takeReference(ann, at(bangkokH), contract)).rejects.toThrow('должность не та');
    expect(ann.documents.list(DOC.reference).length).toBe(0);
  });

  test('верный черновик — копии записи на одноразовые ключи; новому работодателю — только поля вакансии, ни слова о лицензии', async () => {
    bangkokH.endEmployment(ann.did, { to: '2027-11-30' });
    const f = await takeReference(ann, at(bangkokH), contract);
    expect(f).toEqual({ employer: 'Bangkok Hospital Phuket', position: 'Registered nurse', field: 'nursing', from: f.from, to: '2027-11-30' });
    const refs = ann.documents.list(DOC.reference);
    expect(refs.length).toBe(2);
    expect(refs.map(h => h.document.holder)).not.toContain(ann.did);
    mission.o.vacancies.push(senior);
    expect((await applyTo(ann, at(mission), senior)).status).toBe('shortlisted');
    const got = mission.applications().find(a => a.vacancy === 'mhp-senior')!;
    expect(Object.keys(got.fields[DOC.reference]!).sort()).toEqual(['field', 'from', 'position', 'to']);
    // кто подписал запись — виден всегда (иначе её не проверить); поле employer не раскрыто — вакансия его не просила
    expect(JSON.stringify(got.raw)).not.toContain(ann.did);
  });
});
