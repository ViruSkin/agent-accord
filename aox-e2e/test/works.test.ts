// Сквозные сценарии сферы «работы по договору» (ADR 0036, профиль works/v0): поиск мастера рядом и удалённого
// исполнителя, смета этапами, допуск к работам, оплата этапов в эскроу, принятие этапа или молчание заказчика,
// остановка работы, просрочка, файл результата сверяется с актом, спор по этапу и решение арбитра.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(180_000);
import { utf8, type HashId } from '../../aox-core/src/index.ts';
import type { Party, DealEvent } from '../../aox-chain/src/index.ts';
import type { Agent, Hit, QueryTemplate } from '../../aox-agent/src/index.ts';
import type { Contractor, Estimate } from '../../aox-node/examples/works/contractor-service.ts';
import { quoteWorks, orderWorks, acceptStage, stopWorks, disputeWorks, reported } from '../../aox-agent/examples/works/order.ts';
import { startWorksWorld, CUR, type WorksWorld } from '../src/works-world.ts';

const timing = { day_ms: 8_000, grace_ms: 8_000, accept_ms: 6_000 };
const phuket = { lat_e6: 7_890_000, lon_e6: 98_300_000 };
let w: WorksWorld, me: Agent, somsak: Contractor, volt: Contractor, nopermit: Contractor, pixel: Contractor;
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });
const closed = (p: Party, id: string) => p.deal(id)?.closed ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'closed');
const bal = (p: Party) => p.wallet.balance(CUR);
async function balanceIs(p: Party, v: number, ms = 30_000) { await Promise.race([p.wallet.waitUntil(() => bal(p) === v), new Promise(r => setTimeout(r, ms))]); expect(bal(p)).toBe(v); }
const quiet = () => Promise.all([me.party!, somsak.node.party!, pixel.node.party!, w.arbiter.a.node.party!].map(p => p.idle()));
const photos = (tag: string) => [1, 2].map(i => 'sha256:' + (tag + i).padEnd(64, '0').slice(0, 64).replace(/[^0-9a-f]/g, 'a'));
const rub = (amount: number) => ({ amount, currency: CUR });

/** Сметы: ванная — три этапа; проводка — два; дизайн — два, результат файлами. */
const bathroom: Estimate = ({ trade }) => trade === 'tiling' ? [
  { title: 'Демонтаж старой плитки', price: rub(4_000_00), days: 1 },
  { title: 'Разводка труб', price: rub(12_000_00), days: 1 },
  { title: 'Укладка плитки', price: rub(9_000_00), days: 1 }] : null;
const wiring: Estimate = ({ trade }) => trade === 'electric' ? [{ title: 'Проводка', price: rub(15_000_00), days: 1 }, { title: 'Щиток', price: rub(5_000_00), days: 1 }] : null;
const design: Estimate = ({ trade }) => trade === 'design' ? [{ title: 'Три варианта логотипа', price: rub(20_000_00), days: 1 }, { title: 'Логотип и фирменный стиль', price: rub(30_000_00), days: 1 }] : null;

async function find(q: QueryTemplate, who: Contractor): Promise<Hit> {
  const { hits } = await me.searchEverywhere(q);
  const h = hits.find(x => x.author === who.did);
  if (!h) throw new Error('исполнитель не найден');
  return h;
}
const tilers: QueryTemplate = { schema: 'works', type: 'works.service', filters: [{ path: 'trade', op: 'eq', value: 'tiling' }], near: { ...phuket, radius_m: 20_000 } };
const designers: QueryTemplate = { schema: 'works', type: 'works.service', filters: [{ path: 'trade', op: 'eq', value: 'design' }, { path: 'remote', op: 'eq', value: true }] };

/** Заказ ванной у Сомсака: смета, соглашение, оплата трёх этапов; исполнитель внёс гарантию арбитру. */
async function orderBathroom() {
  await quiet();
  const q = await quoteWorks(me, await find(tilers, somsak), { trade: 'tiling', job: 'Ванная 4 м²: снять плитку, переложить трубы, новая плитка', arbiters: w.arbiters });
  const id = await orderWorks(me, q, { chain: w.chain });
  await when(somsak.node.party!, e => e.escrow === id && e.kind === 'deposit' && e.change.role === 'contractor');
  return { q, id };
}
async function doStage(c: Contractor, id: HashId, k: number, o: Parameters<Contractor['stageAct']>[2] = { summary: 'сделано', photos: photos('s' + k) }) {
  c.stageAct(id, k, o);
  expect((await c.report(id, k)).ok).toBe(true);
  for (let i = 0; i < 50 && reported(me, id, k) === null; i++) await new Promise(r => setTimeout(r, 100));
}

beforeAll(async () => {
  w = await startWorksWorld({ dir: new URL('../.test-data/works/', import.meta.url).pathname, timing });
  somsak = await w.addContractor('Сомсак', { kind: 'private', estimate: bathroom, services: [
    { trade: 'tiling', title: 'Плитка, ванные под ключ', price_from: rub(3_000_00), location: { lat_e6: 7_892_000, lon_e6: 98_302_000 }, radius_m: 15_000, remote: false },
    { trade: 'plumbing', title: 'Сантехника', price_from: rub(1_500_00), location: { lat_e6: 7_892_000, lon_e6: 98_302_000 }, radius_m: 15_000, remote: false }] });
  volt = await w.addContractor('Volt Electric', { kind: 'company', permits: ['electric'], estimate: wiring, services: [
    { trade: 'electric', title: 'Электрика', price_from: rub(2_000_00), location: { lat_e6: 7_895_000, lon_e6: 98_305_000 }, radius_m: 20_000, remote: false }] });
  nopermit = await w.addContractor('Сосед-электрик', { kind: 'private', estimate: wiring, services: [
    { trade: 'electric', title: 'Электрика недорого', price_from: rub(500_00), location: { lat_e6: 7_891_000, lon_e6: 98_301_000 }, radius_m: 5_000, remote: false }] });
  pixel = await w.addContractor('Pixel Studio', { kind: 'company', estimate: design, services: [
    { trade: 'design', title: 'Логотипы и фирменный стиль', price_from: rub(10_000_00), remote: true }] });
  me = await w.addClient('client', 50_000_000);
}, 300_000);
afterAll(() => w?.stop());

describe('1. поиск и допуск', () => {
  test('плиточник рядом и удалённый дизайнер находятся; электрик без допуска смету не даёт, с допуском — даёт', async () => {
    expect((await me.searchEverywhere(tilers)).hits.map(h => h.author)).toEqual([somsak.did]);
    expect((await me.searchEverywhere(designers)).hits.map(h => h.author)).toEqual([pixel.did]);
    const electric: QueryTemplate = { schema: 'works', type: 'works.service', filters: [{ path: 'trade', op: 'eq', value: 'electric' }], near: { ...phuket, radius_m: 20_000 } };
    await expect(quoteWorks(me, await find(electric, nopermit), { trade: 'electric', job: 'Проводка в квартире', arbiters: w.arbiters })).rejects.toThrow(/допуск/);
    const q = await quoteWorks(me, await find(electric, volt), { trade: 'electric', job: 'Проводка в квартире', arbiters: w.arbiters });
    expect(q.claims.permit_electric).toBe(true);
    expect(q.price.total.amount).toBe(20_000_00);
  });
});

describe('2. этапы', () => {
  test('ванная: этап принят, этап принят молчанием, последний принят — исполнителю вся сумма, гарантия вернулась', async () => {
    const { q, id } = await orderBathroom();
    const m0 = bal(me.party!), s0 = bal(somsak.node.party!);
    expect(q.terms.stages.map(s => s.title)).toEqual(['Демонтаж старой плитки', 'Разводка труб', 'Укладка плитки']);
    await doStage(somsak, id, 0);
    await acceptStage(me, id, 0);
    await balanceIs(somsak.node.party!, s0 + 4_000_00);                      // этап оплачен сразу
    await doStage(somsak, id, 1);                                             // заказчик молчит — через accept_ms принято
    await balanceIs(somsak.node.party!, s0 + 16_000_00);
    const c = closed(me.party!, id);
    await doStage(somsak, id, 2);
    await acceptStage(me, id, 2);
    await c;
    await balanceIs(somsak.node.party!, s0 + 25_000_00 + q.arbiter.fee);     // гарантия арбитру вернулась
    await balanceIs(me.party!, m0);                                           // всё заблокировано при заказе
  });

  test('остановка после первого этапа: несданные этапы отменены, деньги за них — заказчику', async () => {
    await quiet();
    const m0 = bal(me.party!), s0 = bal(somsak.node.party!);
    const { id } = await orderBathroom();
    await doStage(somsak, id, 0);
    await acceptStage(me, id, 0);
    const c = closed(me.party!, id);
    await stopWorks(me, id, 'передумали делать ремонт');
    await c;
    await balanceIs(somsak.node.party!, s0 + 4_000_00);
    await balanceIs(me.party!, m0 - 4_000_00);
  });

  test('первый этап просрочен — всё назад, разовый триггер сети в срок', async () => {
    await quiet();
    const m0 = bal(me.party!), s0 = bal(somsak.node.party!);
    const { id } = await orderBathroom();
    await closed(me.party!, id);
    await balanceIs(me.party!, m0);
    await balanceIs(somsak.node.party!, s0);
  });
});

describe('3. удалённая работа', () => {
  test('файл результата сверяется с актом: подменённый файл агент не принимает', async () => {
    await quiet();
    const m0 = bal(me.party!), p0 = bal(pixel.node.party!);
    const q = await quoteWorks(me, await find(designers, pixel), { trade: 'design', job: 'Логотип для кофейни', arbiters: w.arbiters });
    const id = await orderWorks(me, q, { chain: w.chain });
    await when(pixel.node.party!, e => e.escrow === id && e.kind === 'deposit' && e.change.role === 'contractor');
    const v1 = utf8('<svg>три варианта</svg>');
    const act = pixel.stageAct(id, 0, { summary: 'три варианта логотипа', files: [{ name: 'concepts.svg', data: v1 }] });
    expect((await pixel.report(id, 0)).ok).toBe(true);
    for (let i = 0; i < 50 && reported(me, id, 0) === null; i++) await new Promise(r => setTimeout(r, 100));
    pixel.tamper(id, act.files[0]!.id, utf8('<svg>другое</svg>'));
    await expect(acceptStage(me, id, 0)).rejects.toThrow(/не сходится с актом/);
    pixel.tamper(id, act.files[0]!.id, v1);
    const got = await acceptStage(me, id, 0);
    expect(new TextDecoder().decode(got.files[0]!.data)).toBe('<svg>три варианта</svg>');
    const c = closed(me.party!, id);
    await doStage(pixel, id, 1, { summary: 'логотип и стиль', files: [{ name: 'logo.svg', data: utf8('<svg>logo</svg>') }] });
    await acceptStage(me, id, 1);
    await c;
    await balanceIs(pixel.node.party!, p0 + 50_000_00);
    await balanceIs(me.party!, m0 - 50_000_00);
  });
});

describe('4. арбитр', () => {
  test('спор по второму этапу: первый уже оплачен, решение — половина за второй, третий не оплачивается; платит проигравший исполнитель', async () => {
    await quiet();
    const m0 = bal(me.party!), s0 = bal(somsak.node.party!), a0 = bal(w.arbiter.a.node.party!);
    const { q, id } = await orderBathroom();
    await doStage(somsak, id, 0);
    await acceptStage(me, id, 0);
    await doStage(somsak, id, 1, { summary: 'трубы разведены', photos: photos('leak') });
    expect((await disputeWorks(me, id, 'труба под раковиной течёт, этап сделан наполовину')).status).toBe('open');
    const c = closed(me.party!, id);
    expect((await w.arbiter.a.rule(id, { amounts: { stage_2: 6_000_00, stage_3: 0 }, forfeit: ['contractor'], reason: 'разводка сделана наполовину, укладка не начата' })).ok).toBe(true);
    await c;
    const fee = q.arbiter.fee;
    await balanceIs(w.arbiter.a.node.party!, a0 + fee);
    await balanceIs(somsak.node.party!, s0 + 4_000_00 + 6_000_00 - fee);
    await balanceIs(me.party!, m0 - 4_000_00 - 6_000_00);                       // залог спора вернулся
  });
});
