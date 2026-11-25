// Сквозные сценарии «приём в клинике» (clinic/v0, ADR 0015): правила клиники в котировке, код встречи на ресепшене,
// запись о приёме в медкарту, страховая с гарантией и лимитом, неявка, бесплатная отмена, срыв приёма клиникой.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import type { HashId } from '../../aox-core/src/index.ts';
import type { Party, DealEvent } from '../../aox-chain/src/index.ts';
import { quoteVisit, bookVisit, cancelVisit, arrivalCode, confirmVisit, type InsuranceChoice } from '../../aox-agent/examples/clinic/visit.ts';
import { payoutIndex } from '../../aox-agent/examples/clinic/profile.ts';
import { startHealthWorld, type HealthWorld } from '../src/health-world.ts';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const policy = { confirm_ms: 2000, handover_ms: 8000, pickup_ms: 10_000 };
let w: HealthWorld;
beforeAll(async () => { w = await startHealthWorld({ dir: new URL('../.test-data/clinic/', import.meta.url).pathname, policy }); }, 180_000);
afterAll(() => w?.stop());

const me = () => w.agent.party!, clinic = () => w.clinic.node.party!, ins = () => w.healthInsurerOrg.node.party!;
const quiet = () => Promise.all([me(), clinic(), ins(), ...w.arbiters.map(x => x.a.node.party!)].map(p => p.idle()));
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });
const closed = (p: Party, id: string) => p.deal(id)?.closed ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'closed');
const linesOf = (id: string, payout: number) => new Promise<void>(res => {
  const ok = () => !!me().deal(id)?.lines.some(l => l?.payout === payout);
  if (ok()) return res();
  const off = me().on(e => { if (e.escrow === id && ok()) { off(); res(); } });
});
async function balanceIs(p: Party, value: number, ms = 20_000) {
  await Promise.race([p.wallet.waitUntil(() => p.wallet.balance('RUB') === value), sleep(ms)]);
  expect(p.wallet.balance('RUB')).toBe(value);
}
async function service(category: string) {
  const { hits } = await w.agent.searchEverywhere({ schema: 'clinic', type: 'clinic.service', filters: [{ path: 'category', op: 'eq', value: category }] });
  const h = hits.find(x => x.author === w.clinic.node.did);
  if (!h) throw new Error(`услуги ${category} нет в каталоге`);
  return h;
}
/** Время приёма: через n «минут» мира. */
const at = (n: number) => new Date(Date.now() + n * w.minute_ms);
const PRICE = 300_000, NO_SHOW = 90_000, PENALTY = 50_000;

describe('приём в клинике', () => {
  test('услуга в каталоге; котировка — с правилами клиники; занятое время второй раз не дают; бесплатная отмена — всё назад', async () => {
    await quiet();
    const b0 = w.bal(me());
    const hit = await service('therapy');
    const when0 = at(300);
    const v = await quoteVisit(w.agent, hit, { at: when0, arbiters: w.buyerArbiters });
    expect(v.price.price.amount).toBe(PRICE);
    expect(v.price.no_show_fee.amount).toBe(NO_SHOW);                   // 30% — правило клиники
    expect(v.price.penalty.amount).toBe(PENALTY);
    expect(v.terms.doctor.name).toBe('Иванова А. А.');
    const id = await bookVisit(w.agent, v, { chain: w.chain });
    await expect(quoteVisit(w.agent, hit, { at: when0, arbiters: w.buyerArbiters })).rejects.toThrow(/свободного врача нет/);
    await linesOf(id, payoutIndex(false).penalty);                      // клиника внесла неустойку и гарантию арбитру
    const done = closed(me(), id);
    expect((await cancelVisit(w.agent, id)).ok).toBe(true);
    await done;
    await balanceIs(me(), b0);
  });

  test('за свой счёт: код на ресепшене, приём, запись о приёме в медкарте, выплата клинике', async () => {
    await quiet();
    const b0 = w.bal(me()), c0 = w.bal(clinic());
    const v = await quoteVisit(w.agent, await service('therapy'), { at: at(5), arbiters: w.buyerArbiters });
    const id = await bookVisit(w.agent, v, { chain: w.chain });
    await linesOf(id, payoutIndex(false).penalty);
    expect((await w.desk.checkIn(id, arrivalCode(w.agent, id))).ok).toBe(true);
    const doctor = await w.doctor('Иванова А. А.');
    const done = closed(me(), id);
    const s = await w.desk.serve(id, { doctor, summary: 'ОРВИ; покой, питьё', diagnosis: 'J06.9' });
    expect(s.ok).toBe(true);
    await done;                                                        // пациент молчал срок подтверждения — выплата клинике
    expect(await w.agent.fetchDocuments(w.clinic.node.did, w.clinicUrl)).toBeGreaterThanOrEqual(1);
    const visit = w.agent.documents.list('health.visit').at(-1)!;
    expect(w.agent.documents.fields(visit.document.id).summary).toBe('ОРВИ; покой, питьё');
    await balanceIs(clinic(), c0 + PRICE);
    await balanceIs(me(), b0 - PRICE);                                 // плата за неявку вернулась
  });

  test('со страховкой: гарантия — страховая платит свою долю, пациент доплачивает; лимит уменьшается', async () => {
    const held = w.healthInsurer.issuePolicy(w.agent.did, { plan: 'базовый', covers: ['therapy', 'diagnostics'], excludes: ['dentistry'], annual_limit: { amount: 400_000, currency: 'RUB' }, copay_pct: 10 });
    expect(await w.agent.fetchDocuments(w.healthInsurerOrg.node.did, w.healthInsurerOrg.url)).toBe(1);
    const insurance: InsuranceChoice = { insurer: w.healthInsurerOrg.node.did, url: w.healthInsurerOrg.url, policy: held.document.id };
    await quiet();
    const b0 = w.bal(me()), c0 = w.bal(clinic()), i0 = w.bal(ins());
    const v = await quoteVisit(w.agent, await service('therapy'), { at: at(5), arbiters: w.buyerArbiters, insurance });
    expect(v.insurance!.share.insured.amount).toBe(270_000);
    expect(v.pay.share.amount).toBe(30_000);
    const id = await bookVisit(w.agent, v, { chain: w.chain });
    expect(w.agent.deals.agreement(id)!.offer.roles.insurer).toBe(w.healthInsurerOrg.node.did);
    await linesOf(id, payoutIndex(true).insured);                      // страховая внесла свою долю
    await linesOf(id, payoutIndex(true).penalty);
    await w.desk.checkIn(id, arrivalCode(w.agent, id));
    const done = closed(me(), id);
    await w.desk.serve(id, { doctor: await w.doctor('Иванова А. А.'), summary: 'осмотр' });
    expect((await confirmVisit(w.agent, id)).ok).toBe(true);
    await done;
    await balanceIs(clinic(), c0 + PRICE);
    await balanceIs(me(), b0 - 30_000);
    await balanceIs(ins(), i0 - 270_000);
    await quiet();
    expect(w.healthInsurer.remaining(held.document.id, 400_000)).toBe(130_000);
    // следующий приём: страховая покрывает только остаток лимита, остальное — пациент
    const v2 = await quoteVisit(w.agent, await service('therapy'), { at: at(400), arbiters: w.buyerArbiters, insurance });
    expect(v2.insurance!.share.insured.amount).toBe(130_000);
    expect(v2.pay.share.amount).toBe(170_000);
    // стоматологию полис не покрывает — гарантии нет; за свой счёт записаться можно
    await expect(quoteVisit(w.agent, await service('dentistry'), { at: at(400), arbiters: w.buyerArbiters, insurance })).rejects.toThrow(/не покрывает/);
    expect((await quoteVisit(w.agent, await service('dentistry'), { at: at(400), arbiters: w.buyerArbiters })).price.price.amount).toBe(800_000);
  });

  test('неявка: клинике — плата за неявку, остальное — пациенту', async () => {
    await quiet();
    const b0 = w.bal(me()), c0 = w.bal(clinic());
    const v = await quoteVisit(w.agent, await service('therapy'), { at: at(1), arbiters: w.buyerArbiters });
    const id = await bookVisit(w.agent, v, { chain: w.chain });
    await closed(me(), id);                                            // срок прихода прошёл — разовый триггер сети
    await balanceIs(clinic(), c0 + NO_SHOW);
    await balanceIs(me(), b0 - NO_SHOW);
  });

  test('клиника отменила приём — пациенту всё назад и неустойка', async () => {
    await quiet();
    const b0 = w.bal(me()), c0 = w.bal(clinic());
    const v = await quoteVisit(w.agent, await service('therapy'), { at: at(300), arbiters: w.buyerArbiters });
    const id = await bookVisit(w.agent, v, { chain: w.chain });
    await linesOf(id, payoutIndex(false).penalty);
    const done = closed(me(), id);
    expect((await w.desk.cancel(id, 'врач заболел')).ok).toBe(true);
    await done;
    await balanceIs(me(), b0 + PENALTY);
    await balanceIs(clinic(), c0 - PENALTY);
  });
});
