// Сквозные сценарии «аптека и медкарта» (ADR 0014): документы у владельца — подписи врача и клиники «поверх»,
// выборочное раскрытие, погашение рецепта в сети (один раз или N раз с интервалом), позиции магазина «по документу».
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
/** Что аптеке нужно из рецепта: лекарство и количество. Диагноз и имя — нет. */
const RX_FIELDS = ['inn', 'form', 'dose', 'quantity'];

let w: HealthWorld;
const logs: string[] = [];
const extra: Agent[] = [];
const pharmacyQuoted = () => logs.filter(l => l.includes('Аптека') || l.includes('рецепт') || l.includes('документ'));
const pickup = (query: QueryTemplate, docs: ReturnType<Agent['documents']['present']>[] = []) =>
  buy(w.agent, { query, quantity: 1, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters, policy, fulfillment: 'pickup', ...(docs.length ? { documents: docs } : {}), log: s => logs.push(s) });
/** Выдать у прилавка: встреча с телефоном покупателя по ближнему каналу, аптека гасит рецепт в сети и пишет «выдано». */
async function dispense(id: HashId) {
  await w.pharmacy.node.fact(id, 'ready');
  const [counter, phone] = proximityPair();
  const [r] = await Promise.all([handOut(w.pharmacy.node, id, counter), w.agent.answerMeeting(phone, q => q.escrow === id)]);
  return r;
}
/** Рецепт пациенту от врача: клиника выдаёт, агент забирает свои документы. */
async function prescribe(doctorName: string, fields: Record<string, Json>, uses = { count: 1, interval_ms: 0 }) {
  const doctor = await w.doctor(doctorName);
  const held = w.clinic.issue({ doctor, holder: w.agent.did, type: 'health.rx', fields, ttlMs: 30 * DAY, uses });
  expect(await w.agent.fetchDocuments(w.clinic.node.did, w.clinicUrl)).toBe(1);
  return { doctor, id: held.document.id, doc: held.document };
}

beforeAll(async () => { w = await startHealthWorld({ dir: new URL('../.test-data/health/', import.meta.url).pathname, policy }); }, 180_000);
afterAll(() => { for (const a of extra) a.close(); w?.stop(); });

describe('1. документы у владельца', () => {
  test('рецепт: подпись врача, поверх — клиники; пациент забирает свои документы, запечатанные для него', async () => {
    const { doctor, id, doc } = await prescribe('Иванова А. А.', { ...amoxicillin, quantity: 1, diagnosis: 'острый фарингит', patient_name: 'Тест Тестов', instructions: 'по 1 капсуле 3 раза в день, 7 дней' });
    const v = verifyDocument(doc);
    expect(v.ok && v.signers).toEqual([doctor.keys.did, w.clinic.node.did]);
    expect(doc.schema).toBe(w.clinic.schemaId as never);              // формат — схема клиники, не ядра
    expect(w.agent.documents.fields(id).diagnosis).toBe('острый фарингит');
    // поменять что-то — подписи не сходятся; убрать клинику — подпись врача остаётся, но правило аптеки не пройдёт
    expect(verifyDocument({ ...doc, uses: { count: 9, interval_ms: 0 } }).ok).toBe(false);
    expect(verifyDocument({ ...doc, sigs: [doc.sigs[1]!, doc.sigs[0]!] }).ok).toBe(false);
    // повторный запрос — новых нет; документ не по схеме клиники не выдаётся
    expect(await w.agent.fetchDocuments(w.clinic.node.did, w.clinicUrl)).toBe(0);
    expect(() => w.clinic.issue({ doctor, holder: w.agent.did, type: 'health.rx', fields: { inn: 'x' }, ttlMs: DAY })).toThrow(/не по схеме/);
  });

  test('запись медкарты без погашения (аллергия) — у пациента; показывать можно по одному полю', async () => {
    const doctor = await w.doctor('Петров П. П.');
    w.clinic.issue({ doctor, holder: w.agent.did, type: 'health.allergy', fields: { substance: 'пенициллин', reaction: 'крапивница' }, ttlMs: 365 * DAY });
    await w.agent.fetchDocuments(w.clinic.node.did, w.clinicUrl);
    const allergy = w.agent.documents.list('health.allergy')[0]!;
    expect(allergy.document.uses).toBeNull();
    const shown = w.agent.documents.present(allergy.document.id, ['substance']);
    expect(shown.disclosures.map(d => d.name)).toEqual(['substance']);
  });
});

describe('2. аптека', () => {
  test('без рецепта — как обычный магазин', async () => {
    const r = await pickup(drug('paracetamol', 'pharmacy.otc'));
    expect(r.ok).toBe(true);
    expect(w.agent.deals.agreement(r.agreementId as HashId)!.offer.roles.seller).toBe(w.pharmacy.node.did);
  });

  test('по рецепту без рецепта — отказ; с рецептом — продаёт, видит лекарство, но не диагноз; при выдаче гасит в сети', async () => {
    logs.length = 0;
    await expect(pickup(drug('amoxicillin'))).rejects.toThrow(/самовывозом рядом/);
    expect(pharmacyQuoted().some(l => l.includes('нужен документ health.rx'))).toBe(true);
    const rx = w.agent.documents.list('health.rx').find(h => h.document.uses?.count === 1)!;
    const shown = w.agent.documents.present(rx.document.id, RX_FIELDS);
    expect(shown.disclosures.some(d => d.name === 'diagnosis' || d.name === 'patient_name')).toBe(false);
    const r = await pickup(drug('amoxicillin'), [shown]);
    expect(r.ok).toBe(true);
    const id = r.agreementId as HashId;
    expect(dealDocuments(w.pharmacy.node, id).map(d => d.id)).toEqual([rx.document.id]);
    // до выдачи рецепт не погашен; выдали — погашен, в сети только метка
    expect((await documentUses(w.chain.url, [useTag(rx.document, 0)]))[useTag(rx.document, 0)]).toBeNull();
    expect((await dispense(id)).ok).toBe(true);
    const used = (await documentUses(w.chain.url, [useTag(rx.document, 0)]))[useTag(rx.document, 0)];
    expect(used?.by).toBe(w.pharmacy.node.did);
    expect(JSON.stringify(w.chainNode.state.uses)).not.toContain(rx.document.id);
  });

  test('тот же рецепт ещё раз — аптека не продаёт, а сеть не примет второе погашение', async () => {
    const rx = w.agent.documents.list('health.rx').find(h => h.document.uses?.count === 1)!;
    logs.length = 0;
    await expect(pickup(drug('amoxicillin'), [w.agent.documents.present(rx.document.id, RX_FIELDS)])).rejects.toThrow();
    expect(pharmacyQuoted().some(l => l.includes('погашен полностью'))).toBe(true);
    const again = await w.pharmacy.node.useDocument(rx.document);
    expect(again.ok).toBe(false);
  });

  test('повторный рецепт: 2 выдачи, не чаще интервала — раньше срока ни аптека, ни сеть не дают', async () => {
    const interval = 6000;
    const { id } = await prescribe('Сидорова С. С.', { ...metformin, quantity: 1, diagnosis: 'сахарный диабет 2 типа' }, { count: 2, interval_ms: interval });
    const show = () => [w.agent.documents.present(id, RX_FIELDS)];
    const r1 = await pickup(drug('metformin'), show());
    expect((await dispense(r1.agreementId as HashId)).ok).toBe(true);
    const firstAt = Date.now();
    logs.length = 0;
    await expect(pickup(drug('metformin'), show())).rejects.toThrow();
    expect(pharmacyQuoted().some(l => l.includes('не раньше'))).toBe(true);
    // и в обход аптеки: сеть сама не примет погашение раньше интервала
    const early = await w.pharmacy.node.useDocument(w.agent.documents.get(id)!.document);
    expect(early.ok).toBe(false);
    expect(early.error).toMatch(/рано/);
    await sleep(interval - (Date.now() - firstAt) + 1500);   // срок из рецепта: человек пришёл через месяц
    const r2 = await pickup(drug('metformin'), show());
    expect((await dispense(r2.agreementId as HashId)).ok).toBe(true);
    await expect(pickup(drug('metformin'), show())).rejects.toThrow();   // выдачи кончились
  }, 120_000);

  test('чужой рецепт: предъявить документ может только его владелец', async () => {
    const other = await Agent.init(new URL('../.test-data/health/other/', import.meta.url).pathname);
    extra.push(other);
    const { id } = await prescribe('Кузнецов К. К.', { ...amoxicillin, quantity: 1 });
    const stolen = w.agent.documents.present(id, RX_FIELDS);
    const item = { product_code: 'amoxicillin-500-16', sku: 'amoxicillin-500-16', quantity: 1 };
    await expect(other.deals.requestQuote(w.pharmacy.node.did, w.pharmacy.url, { items: [item], fulfillment: 'pickup', documents: [stolen] as unknown as Json })).rejects.toThrow(/не его владелец/);
  });

  test('подписал только врач, без клиники — аптека не принимает; количество больше, чем в рецепте, — тоже', async () => {
    const doctor = await w.doctor('Смирнов С. С.');
    const { document, disclosures } = draftDocument({ type: 'health.rx', holder: w.agent.did, fields: { ...amoxicillin, quantity: 1 }, ttlMs: DAY, uses: { count: 1, interval_ms: 0 } });
    const onlyDoctor: Document = signDocument(doctor.keys, document);
    expect(w.agent.documents.add([{ document: onlyDoctor, disclosures, signers: [doctor.passport] }])).toBe(1);
    const item = (q: number) => ({ product_code: 'amoxicillin-500-16', sku: 'amoxicillin-500-16', quantity: q });
    await expect(w.agent.deals.requestQuote(w.pharmacy.node.did, w.pharmacy.url, { items: [item(1)], fulfillment: 'pickup', documents: [w.agent.documents.present(onlyDoctor.id, RX_FIELDS)] as unknown as Json })).rejects.toThrow(/клиника/);
    const { id } = await prescribe('Смирнова Е. Е.', { ...amoxicillin, quantity: 1 });
    await expect(w.agent.deals.requestQuote(w.pharmacy.node.did, w.pharmacy.url, { items: [item(3)], fulfillment: 'pickup', documents: [w.agent.documents.present(id, RX_FIELDS)] as unknown as Json })).rejects.toThrow(/меньше/);
  });

  test('лицензию врача отозвали — по его рецептам аптека сразу перестаёт продавать', async () => {
    const { doctor, id } = await prescribe('Волков В. В.', { ...amoxicillin, quantity: 1 });
    const item = { product_code: 'amoxicillin-500-16', sku: 'amoxicillin-500-16', quantity: 1 };
    const ask = () => w.agent.deals.requestQuote(w.pharmacy.node.did, w.pharmacy.url, { items: [item], fulfillment: 'pickup', documents: [w.agent.documents.present(id, RX_FIELDS)] as unknown as Json });
    expect((await ask()).issuer).toBe(w.pharmacy.node.did);
    const seen = new Promise<void>(res => { const off = w.pharmacyFeed.onChange(() => { if (w.pharmacyFeed.view.isCredentialRevoked(w.registry.did, doctor.credentialId)) { off(); res(); } }); });
    await w.registry.revoke(doctor.credentialId, 'лицензия отозвана');
    await seen;                                                  // отзыв пришёл по подписке, без опроса
    await expect(ask()).rejects.toThrow(/отозван/);
  });
});
