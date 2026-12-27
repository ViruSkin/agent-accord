// Сквозные сценарии «коммунальные услуги» (utility/v0, ADR 0103): регулятор назначает тариф поставщику документом,
// лаборатория подтверждает поверку счётчика, счётчик сам подписывает показания. Агент абонента платит каждый период
// сам по счётчику и тарифу регулятора; поверка кончилась — по нормативу; окончание — долг из залога по акту.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(240_000);
import { generateKeyPair, draftDocument, signDocument, selectDisclosures, type Did, type Json, type HeldDocument } from '../../accord-core/src/index.ts';
import type { Party } from '../../accord-chain/src/index.ts';
import { startWorld, CUR, type World } from '../src/world.ts';
import { UtilitySupplier } from '../../accord-node/examples/utility/supplier-service.ts';
import { Meter, TARIFF_TYPE, METER_TYPE, REGULATOR_CLAIM, LAB_CLAIM, depositOf, type Tariff } from '../../accord-node/examples/utility/profile.ts';
import { quoteUtility, signUtility, closeUtility, renewVerification, onUtilityNotice, stopUtilityTimers, utility, type UtilityNotice } from '../../accord-agent/examples/utility/utility.ts';

type Org = Awaited<ReturnType<World['org']>>;
const timing = { connect_ms: 20_000, period_ms: 12_000, claim_ms: 5_000 };
const ZONE = 'TH-83', YEAR = 365 * 86_400_000;
const T1: Tariff = { resource: 'power', zone: ZONE, unit: 'kWh', per_unit: 500, fixed: 10_000, norm: 150, currency: CUR };
/** Новый тариф регулятора (с середины первого договора — и дальше). */
const T2: Tariff = { ...T1, per_unit: 600 };
let w: World, regulator: Org, lab: Org, grid: UtilitySupplier, gridUrl: string, fake: { did: Did; url: string };

/** Документ от организации: подпись и её паспорт с нужным утверждением. */
function issue(by: Org, claim: string, type: string, holder: Did, fields: Record<string, Json>, ttlMs: number): HeldDocument {
  const { document, disclosures } = draftDocument({ type, holder, fields, ttlMs, decoys: 2 });
  const c = by.node.credentialState()!;
  return { document: signDocument(by.node.keys, document), disclosures, signers: [{ credential: c.credential!, disclosures: selectDisclosures(c.disclosures!, ['legal_name', claim]) }] };
}
const tariffDoc = (by: Org, claim: string, holder: Did, t: Tariff) => issue(by, claim, TARIFF_TYPE, holder, t as unknown as Record<string, Json>, YEAR);
const meterDoc = (m: Meter, point: string, ttlMs: number, by = lab, claim = LAB_CLAIM) => issue(by, claim, METER_TYPE, w.agent.did, { meter: m.did, resource: 'power', point, serial: `EM-${point}` }, ttlMs);
const bal = (p: Party) => p.wallet.balance(CUR);
const waitBal = (p: Party, v: number) => p.wallet.waitUntil(() => bal(p) === v).then(() => expect(bal(p)).toBe(v));

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/utility/', import.meta.url).pathname, buyerFunds: 3_000_000 });
  regulator = await w.org('regulator', { legal_name: 'Energy Regulatory Commission', [REGULATOR_CLAIM]: true }, () => ({}));
  lab = await w.org('lab', { legal_name: 'Phuket Metrology Centre', [LAB_CLAIM]: true }, () => ({}));
  const org = await w.org('grid', { legal_name: 'Provincial Electricity Authority' }, n => {
    grid = new UtilitySupplier(n, { chains: [w.chain.did], view: () => w.trustView(), arbiters: w.shopArbiterPolicy.arbiters, resource: 'power', zone: ZONE,
      tariff: tariffDoc(regulator, REGULATOR_CLAIM, n.did, T1), timing });
    return { behavior: grid.behavior(), extra: grid.handlers() };
  });
  gridUrl = org.url;
  // «тариф» себе выписала не регулятор, а лаборатория
  const f = await w.org('fake-grid', { legal_name: 'Cheap Power Ltd' }, n => {
    const s = new UtilitySupplier(n, { chains: [w.chain.did], view: () => w.trustView(), arbiters: w.shopArbiterPolicy.arbiters, resource: 'power', zone: ZONE,
      tariff: tariffDoc(lab, LAB_CLAIM, n.did, { ...T1, per_unit: 900 }), timing });
    return { behavior: s.behavior(), extra: s.handlers() };
  });
  fake = { did: f.node.did, url: f.url };
  w.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);
  await w.mint(grid.node.payTo(), 500_000); await grid.node.party!.wallet.waitBalance(CUR, 500_000);
}, 240_000);
afterAll(() => { stopUtilityTimers(w.agent); w?.stop(); });

const supplier = () => ({ did: grid.did, url: gridUrl });

describe('коммунальные услуги: документы', () => {
  test('тариф не от регулятора — агент не подключается; поверка не от лаборатории — тоже', async () => {
    const m = new Meter(generateKeyPair(), 1_000);
    await expect(quoteUtility(w.agent, fake, { point: 'P-FAKE', resource: 'power', zone: ZONE, meter: meterDoc(m, 'P-FAKE', YEAR), device: m, arbiters: w.buyerArbiters }))
      .rejects.toThrow('тариф назначил не регулятор');
    await expect(quoteUtility(w.agent, supplier(), { point: 'P-NOLAB', resource: 'power', zone: ZONE, meter: meterDoc(m, 'P-NOLAB', YEAR, regulator, REGULATOR_CLAIM), device: m, arbiters: w.buyerArbiters }))
      .rejects.toThrow('поверку подписала не лаборатория');
  });
});

describe('коммунальные услуги: оплата по счётчику', () => {
  test('три периода сами по счётчику, новый тариф регулятора — с ближайшего счёта; окончание — долг из залога, остаток назад', async () => {
    const m = new Meter(generateKeyPair(), 1_000);
    const q = await quoteUtility(w.agent, supplier(), { point: 'PKT-KATA-7', resource: 'power', zone: ZONE, meter: meterDoc(m, 'PKT-KATA-7', YEAR), device: m, arbiters: w.buyerArbiters });
    expect(q.terms.deposit.amount).toBe(depositOf(T1));
    m.add(120);
    const me = w.agent.party!, g = grid.node.party!;
    await Promise.all([me.idle(), g.idle()]);
    const a0 = bal(me), g0 = bal(g);
    const id = await signUtility(w.agent, q, { chain: w.chain, autopay: true, device: m });
    // гарантия арбитру поставщика — в эскроу, её вычитаем из его баланса до закрытия
    const fee = q.arbiter.fee;
    await waitBal(g, g0 - fee + 10_000 + 120 * 500);                         // период 1: 120 кВт·ч по счётчику
    m.add(80);
    await waitBal(g, g0 - fee + 70_000 + 10_000 + 80 * 500);                 // период 2
    // регулятор назначил новый тариф: поставщик предъявляет его со следующим счётом, агент проверяет подпись регулятора
    grid.setTariff(tariffDoc(regulator, REGULATOR_CLAIM, grid.did, T2));
    m.add(50);
    await waitBal(g, g0 - fee + 120_000 + 10_000 + 50 * 600);               // период 3 — по новой цене
    expect(utility(w.agent, id)!.paid).toEqual([0, 1, 2]);
    m.add(30);
    const r = await closeUtility(w.agent, id);
    expect(r).toEqual({ debt: 10_000 + 30 * 600, unpaid: 1 });              // начатый период: плата и 30 кВт·ч
    await waitBal(g, g0 + 160_000 + 28_000);                                  // долг из залога, гарантия арбитру вернулась
    await waitBal(me, a0 - 188_000);                                          // остаток залога — назад
  });

  test('поверка кончилась — человеку сразу, период по нормативу; новая поверка — отсчёт заново, по счётчику со следующего', async () => {
    const m = new Meter(generateKeyPair(), 5_000);
    const notices: UtilityNotice[] = [];
    const off = onUtilityNotice(n => notices.push(n));
    const q = await quoteUtility(w.agent, supplier(), { point: 'PKT-RAWAI-3', resource: 'power', zone: ZONE, meter: meterDoc(m, 'PKT-RAWAI-3', 16_000), device: m, arbiters: w.buyerArbiters });
    m.add(40);
    const g = grid.node.party!;
    await g.idle();
    const g0 = bal(g), fee = q.arbiter.fee, norm = 10_000 + 150 * 600;   // тариф уже новый
    const id = await signUtility(w.agent, q, { chain: w.chain, autopay: true, device: m });
    await waitBal(g, g0 - fee + 10_000 + 40 * 600);                          // период 1 — по счётчику
    m.add(999);                                                               // поверки уже нет — это число не в счёт
    await waitBal(g, g0 - fee + 34_000 + norm);                              // период 2 — по нормативу
    expect(notices.filter(n => n.utility === id).map(n => n.kind)).toEqual(['verification_expired']);
    renewVerification(w.agent, id, meterDoc(m, 'PKT-RAWAI-3', YEAR));
    m.add(10);
    await waitBal(g, g0 - fee + 34_000 + 2 * norm);                          // период 3: после перерыва — норматив, отсчёт с этого показания
    m.add(20);
    expect(await closeUtility(w.agent, id)).toEqual({ debt: 10_000 + 20 * 600, unpaid: 1 });
    await waitBal(g, g0 + 34_000 + 2 * norm + 22_000);
    off();
  });
});
