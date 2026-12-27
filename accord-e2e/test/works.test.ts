// Сквозные сценарии сферы «работы по договору» (ADR 0036, профиль works/v0): поиск мастера рядом и удалённого
// исполнителя, смета этапами, допуск к работам, оплата этапов в эскроу, принятие этапа или молчание заказчика,
// остановка работы, просрочка, файл результата сверяется с актом, спор по этапу и решение арбитра; предварительный
// договор с задатком (ADR 0079): бригада забронирована заранее, отказ бригады — задаток вдвое, «стоп» вместо отказа
// задаток не возвращает.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(180_000);
import { utf8, proximityPair, type HashId } from '../../accord-core/src/index.ts';
import type { Party, DealEvent } from '../../accord-chain/src/index.ts';
import type { Agent, Hit, QueryTemplate } from '../../accord-agent/src/index.ts';
import type { Contractor, Estimate } from '../../accord-node/examples/works/contractor-service.ts';
import { quoteWorks, orderWorks, continueWorks, payWorksRest as payRest, acceptStage, stopWorks, disputeWorks, reported, claimDefect, acceptFix, acceptOnSite, payWorksRest } from '../../accord-agent/examples/works/order.ts';
import { worksPlan } from '../../accord-node/examples/works/profile.ts';
import { startWorksWorld, CUR, type WorksWorld } from '../src/works-world.ts';
import { createMessageServer, type BidOutcome } from '../../accord-core/src/index.ts';
import { openTender, tenderBehavior, tenderWinner, settleTender } from '../../accord-agent/examples/works/tender.ts';

const timing = { day_ms: 8_000, grace_ms: 8_000, accept_ms: 6_000 };
const phuket = { lat_e6: 7_890_000, lon_e6: 98_300_000 };
let w: WorksWorld, me: Agent, somsak: Contractor, volt: Contractor, nopermit: Contractor, pixel: Contractor, paint: Contractor, build: Contractor, lab: Contractor, labPro: Contractor;
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });
const closed = (p: Party, id: string) => p.deal(id)?.closed ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'closed');
const bal = (p: Party) => p.wallet.balance(CUR);
async function balanceIs(p: Party, v: number, ms = 120_000) { await Promise.race([p.wallet.waitUntil(() => bal(p) === v), new Promise(r => setTimeout(r, ms))]); expect(bal(p)).toBe(v); }
const quiet = () => Promise.all([me.party!, somsak.node.party!, pixel.node.party!, w.arbiter.a.node.party!].map(p => p.idle()));
const photos = (tag: string) => [1, 2].map(i => 'sha256:' + (tag + i).padEnd(64, '0').slice(0, 64).replace(/[^0-9a-f]/g, 'a'));
const rub = (amount: number) => ({ amount, currency: CUR });

/** Сметы: ванная — три этапа; проводка — два; дизайн — два, результат файлами. */
const bathroom: Estimate = ({ trade }) => trade === 'plumbing' ? [{ title: 'Замена смесителя на кухне', price: rub(2_500_00), days: 1, on_site: true }] : trade === 'tiling' ? [
  { title: 'Демонтаж старой плитки', price: rub(4_000_00), days: 1 },
  { title: 'Разводка труб', price: rub(12_000_00), days: 1 },
  { title: 'Укладка плитки', price: rub(9_000_00), days: 1 }] : null;
const wiring: Estimate = ({ trade }) => trade === 'electric' ? [{ title: 'Проводка', price: rub(15_000_00), days: 1 }, { title: 'Щиток', price: rub(5_000_00), days: 1 }] : null;
const painting: Estimate = ({ trade, job }) => trade === 'painting' ? (job.startsWith('Ещё') ? [{ title: 'Покраска потолка', price: rub(5_000_00), days: 1 }]
  : [{ title: 'Подготовка стен', price: rub(6_000_00), days: 1 }, { title: 'Покраска', price: rub(14_000_00), days: 1 }]) : null;
const kitchen: Estimate = ({ trade }) => trade === 'tiling' ? [{ title: 'Демонтаж и черновые работы', price: rub(20_000_00), days: 1 }, { title: 'Чистовая отделка', price: rub(40_000_00), days: 1 }] : null;
/** Длинная работа: пять этапов — три в первой сделке, два в продолжении. */
const webapp: Estimate = ({ trade }) => trade === 'code' ? ['Прототип', 'Каталог', 'Корзина', 'Оплата', 'Запуск'].map((title, i) => ({ title, price: rub((i + 1) * 1_000_00), days: 1 })) : null;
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
  await somsak.node.party!.idle();                                         // свой залог исполнитель уже провёл — можно мерить балансы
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
  // длинная работа с гарантией (удержание 10 %, в продолжении) и предварительным договором (задаток 20 % первого этапа)
  labPro = await w.addContractor('Code Lab Pro', { kind: 'company', estimate: webapp, warranty: { days: 2, fix_days: 1, bp: 1_000 }, earnest: { bp: 2_000, due_days: 2, counter_days: 1 }, funds: 2_000_000,
    services: [{ trade: 'code', title: 'Веб-приложения с гарантией', price_from: rub(10_000_00), remote: true }] });
  lab = await w.addContractor('Code Lab', { kind: 'company', estimate: webapp, services: [{ trade: 'code', title: 'Веб-приложения', price_from: rub(10_000_00), remote: true }] });
  // маляр с гарантией: 2 «дня», на исправление — 1, удержание 10% с последнего этапа
  paint = await w.addContractor('Kittisak Painting', { kind: 'private', estimate: painting, warranty: { days: 2, fix_days: 1, bp: 1_000 }, services: [
    { trade: 'painting', title: 'Покраска стен', price_from: rub(2_000_00), location: { lat_e6: 7_893_000, lon_e6: 98_303_000 }, radius_m: 15_000, remote: false }] });
  // бригада, которую бронируют заранее: задаток 20 % первого этапа, остаток — через 2 «дня», встречный задаток — за 1
  build = await w.addContractor('Andaman Build', { kind: 'company', estimate: kitchen, earnest: { bp: 2_000, due_days: 2, counter_days: 1 }, funds: 2_000_000, services: [
    { trade: 'tiling', title: 'Ремонт кухонь под ключ, запись заранее', price_from: rub(10_000_00), location: { lat_e6: 7_894_000, lon_e6: 98_304_000 }, radius_m: 20_000, remote: false }] });
  me = await w.addClient('client', 50_000_000);
}, 300_000);
afterAll(() => w?.stop());

describe('1. поиск и допуск', () => {
  test('плиточник рядом и удалённый дизайнер находятся; электрик без допуска смету не даёт, с допуском — даёт', async () => {
    expect(new Set((await me.searchEverywhere(tilers)).hits.map(h => h.author))).toEqual(new Set([somsak.did, build.did]));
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

describe('5. гарантия и доп. смета', () => {
  const painters: QueryTemplate = { schema: 'works', type: 'works.service', filters: [{ path: 'trade', op: 'eq', value: 'painting' }], near: { ...phuket, radius_m: 20_000 } };
  const quietP = () => Promise.all([me.party!, paint.node.party!, w.arbiter.a.node.party!].map(p => p.idle()));
  /** Покраска с гарантией: оба этапа сданы и приняты; удержание — ещё не выплачено. */
  async function paintedRoom() {
    await quietP();
    const m0 = bal(me.party!), p0 = bal(paint.node.party!);
    const q = await quoteWorks(me, await find(painters, paint), { trade: 'painting', job: 'Покрасить комнату 15 м²', arbiters: w.arbiters });
    const id = await orderWorks(me, q, { chain: w.chain });
    await when(paint.node.party!, e => e.escrow === id && e.kind === 'deposit' && e.change.role === 'contractor');
    const p1 = bal(paint.node.party!);
    await doStage(paint, id, 0); await acceptStage(me, id, 0);
    await doStage(paint, id, 1); await acceptStage(me, id, 1);
    await balanceIs(paint.node.party!, p1 + 18_000_00);                       // этапы оплачены, 10% удержано на гарантию
    return { q, id, m0, p0 };
  }

  test('смета с гарантией: удержание 10% из последнего этапа, итог для заказчика тот же', async () => {
    const q = await quoteWorks(me, await find(painters, paint), { trade: 'painting', job: 'Покрасить комнату 15 м²', arbiters: w.arbiters });
    expect(q.price.total.amount).toBe(20_000_00);
    expect(q.price.retention?.amount).toBe(2_000_00);
    expect(q.price.stages.map(s => s.amount)).toEqual([6_000_00, 12_000_00]);
    expect(q.terms.warranty).toEqual({ ms: 2 * timing.day_ms, fix_ms: timing.day_ms });
  });

  test('гарантия прошла без претензий — удержание исполнителю ровно по сроку', async () => {
    const { q, id, m0, p0 } = await paintedRoom();
    const c = closed(me.party!, id);
    await c;
    await balanceIs(paint.node.party!, p0 + 20_000_00);
    await balanceIs(me.party!, m0 - 20_000_00);
    void q;
  });

  test('претензия в гарантию: исполнитель исправил, заказчик принял — удержание исполнителю', async () => {
    const { id, m0, p0 } = await paintedRoom();
    await claimDefect(me, id, 'краска отслоилась у окна');
    const c = closed(me.party!, id);
    expect((await paint.fixDefect(id, 'перекрасил откос')).ok).toBe(true);
    await acceptFix(me, id);
    await c;
    await balanceIs(paint.node.party!, p0 + 20_000_00);
    await balanceIs(me.party!, m0 - 20_000_00);
  });

  test('претензия, а исполнитель не исправил к сроку — удержание заказчику', async () => {
    const { id, m0, p0 } = await paintedRoom();
    const c = closed(me.party!, id);
    await claimDefect(me, id, 'пятна на стене');
    await c;                                                                  // разовый триггер: срок на исправление
    await balanceIs(paint.node.party!, p0 + 18_000_00);
    await balanceIs(me.party!, m0 - 18_000_00);
  });

  test('доп. смета к начатой работе: тот же арбитр, своя оплата; к закрытой работе — нельзя', async () => {
    await quietP();
    const q = await quoteWorks(me, await find(painters, paint), { trade: 'painting', job: 'Покрасить комнату 15 м²', arbiters: w.arbiters });
    const id = await orderWorks(me, q, { chain: w.chain });
    await when(paint.node.party!, e => e.escrow === id && e.kind === 'deposit' && e.change.role === 'contractor');
    const extra = await quoteWorks(me, await find(painters, paint), { trade: 'painting', job: 'Ещё потолок', arbiters: w.arbiters, change_of: id });
    expect(extra.arbiter.did).toBe(q.arbiter.did);
    expect(extra.terms.change_of).toBe(id);
    const xid = await orderWorks(me, extra, { chain: w.chain });
    expect(me.deals.agreement(xid)!.offer.roles.arbiter).toBe(q.arbiter.did);
    await when(paint.node.party!, e => e.escrow === xid && e.kind === 'deposit' && e.change.role === 'contractor');
    const c = closed(me.party!, id);
    await stopWorks(me, id, 'основную работу отменили');
    await c;
    await expect(quoteWorks(me, await find(painters, paint), { trade: 'painting', job: 'Ещё стены', arbiters: w.arbiters, change_of: id })).rejects.toThrow(/закрыта/);
    expect(me.party!.deal(xid)!.closed).toBe(false);                         // доп. смета живёт своей сделкой
    await stopWorks(me, xid, 'и потолок тоже');
  });
});

describe('сдача на месте (ADR 0076)', () => {
  const plumbers: QueryTemplate = { schema: 'works', type: 'works.service', filters: [{ path: 'trade', op: 'eq', value: 'plumbing' }], near: { ...phuket, radius_m: 20_000 } };
  test('сантехник сдаёт этап только встречей с заказчиком под хеш акта: без встречи — не сдать, молчанием — не принять', async () => {
    await quiet();
    const q = await quoteWorks(me, await find(plumbers, somsak), { trade: 'plumbing', job: 'Течёт смеситель на кухне — заменить', arbiters: w.arbiters });
    expect(q.terms.stages[0]!.on_site).toBe(true);
    // в плане этапа на месте нет пути «молчание после сдачи»: только встреча или арбитр
    expect(JSON.stringify(worksPlan(q.terms.stages).payouts[0]!.release)).not.toContain('after');
    const id = await orderBathroomLike(q);
    const m0 = bal(me.party!), s0 = bal(somsak.node.party!);
    await expect(acceptOnSite(me, id, 0, proximityPair()[1])).rejects.toThrow('акта');
    somsak.stageAct(id, 0, { summary: 'Смеситель заменён, течи нет', photos: photos('tap') });
    expect(() => somsak.report(id, 0)).toThrow('на месте');
    const c = closed(me.party!, id);
    const [door, phone] = proximityPair();
    const [r, token] = await Promise.all([somsak.handOver(id, 0, door), acceptOnSite(me, id, 0, phone)]);
    expect(token).not.toBeNull();
    expect(r.ok).toBe(true);
    await c;
    await balanceIs(somsak.node.party!, s0 + 2_500_00);
    await balanceIs(me.party!, m0);
  });
});
async function orderBathroomLike(q: Awaited<ReturnType<typeof quoteWorks>>) {
  const id = await orderWorks(me, q, { chain: w.chain });
  await when(somsak.node.party!, e => e.escrow === id && e.kind === 'deposit' && e.change.role === 'contractor');
  await somsak.node.party!.idle();
  await me.party!.idle();
  return id;
}

describe('работы: предварительный договор и задаток (ADR 0079)', () => {
  async function book() {
    await Promise.all([me.party!.idle(), build.node.party!.idle()]);
    const q = await quoteWorks(me, await find(tilers, build), { trade: 'tiling', job: 'Кухня 9 м² под ключ, начать через месяц', arbiters: w.arbiters, preliminary: true });
    expect(q.terms.earnest!.amount).toBe(Math.floor(q.price.stages[0]!.amount * 2_000 / 10_000));
    const counter = when(me.party!, e => e.kind === 'deposit' && e.change.role === 'contractor');
    const id = await orderWorks(me, q, { chain: w.chain });
    await counter;
    await Promise.all([me.party!.idle(), build.node.party!.idle()]);
    return { q, id, E: q.terms.earnest!.amount };
  }

  test('бригада забронирована задатком; остаток внесён к сроку — работа идёт этапами, задаток в счёт первого этапа', async () => {
    const m0 = bal(me.party!), c0 = bal(build.node.party!);
    const { q, id, E } = await book();
    expect(build.funded(id)).toBe(false);                 // пока только задаток — работу не начинают
    await balanceIs(me.party!, m0 - E);
    await payWorksRest(me, id);
    await build.whenFunded(id);
    const done = closed(me.party!, id);
    for (const k of [0, 1]) { await doStage(build, id, k); await acceptStage(me, id, k); }
    await done;
    await balanceIs(me.party!, m0 - q.price.total.amount);
    await balanceIs(build.node.party!, c0 + q.price.total.amount);
  });

  test('бригада взяла заказ крупнее и отказалась до оплаты остатка — заказчику задаток вдвое', async () => {
    const m0 = bal(me.party!), c0 = bal(build.node.party!);
    const { id, E } = await book();
    const done = closed(me.party!, id);
    expect((await build.withdraw(id, 'взяли объект крупнее на эти даты')).ok).toBe(true);
    await done;
    await balanceIs(me.party!, m0 + E);
    await balanceIs(build.node.party!, c0 - E);
  });

  test('заказчик нажал «стоп» вместо отказа и не внёс остаток — задаток всё равно у бригады', async () => {
    const m0 = bal(me.party!), c0 = bal(build.node.party!);
    const { id, E } = await book();
    await stopWorks(me, id, 'передумали делать кухню');
    await closed(me.party!, id);
    await balanceIs(me.party!, m0 - E);
    await balanceIs(build.node.party!, c0 + E);
  });
});

describe('обратные торги: тендер заказчика (ADR 0084)', () => {
  test('исполнители ставят цену закрыто; выигрывает наименьшая; смету даёт только победитель на свою цену; задатки — назад', async () => {
    const client = await w.addClient('tender-client', 5_000_000);
    const arbiters = w.arbiters.trusted.map(a => a.did);
    // у человека нет своего узла: агент сам принимает ставки (его сервер сообщений)
    const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: createMessageServer(client.keys, client.handlers(tenderBehavior(client, { chains: [w.chain.did], arbiters }))) });
    const url = `http://127.0.0.1:${srv.port}`;
    try {
      const job = 'Кухня 10 м²: снять старую плитку, новая плитка';
      await Promise.all([somsak, build].map(c => c.node.party!.idle()));
      const pre = [somsak, build].map(c => bal(c.node.party!));
      for (const c of [somsak, build]) await w.mint(c.node.payTo(), 200_000);
      await Promise.all([somsak, build].map((c, i) => c.node.party!.wallet.waitUntil(() => bal(c.node.party!) === pre[i]! + 200_000)));
      // ставки — после открытия, поэтому все участники уже готовы
      const lot = openTender(client, { chains: [w.chain.did], arbiters, trade: 'tiling', job, currency: CUR, max_price: 3_000_000, deposit: 50_000, close_ms: 15_000, reveal_ms: 5_000, pay_ms: 60_000 });
      await Promise.all([client.party!, somsak.node.party!, build.node.party!].map(p => p.idle()));
      const [c0, s1, b1] = [bal(client.party!), bal(somsak.node.party!), bal(build.node.party!)];
      const ref = { organizer: client.did, url, lot, chain: w.chain, arbiters: w.arbiters };
      await expect(build.bidTender({ ...ref, amount: 3_500_000 })).rejects.toThrow('от 1 до 3000000');
      const outcome = (c: Contractor) => new Promise<BidOutcome>(r => c.bidder.onOutcome(r));
      const [so, bo] = [outcome(somsak), outcome(build)];
      await somsak.bidTender({ ...ref, amount: 2_300_000 });
      await build.bidTender({ ...ref, amount: 2_100_000 });
      const [sOut, bOut] = await Promise.all([so, bo]);
      expect(sOut).toMatchObject({ ok: true, won: false });
      expect(bOut).toMatchObject({ ok: true, won: true, price: 2_100_000 });
      expect(tenderWinner(client, lot)).toEqual({ contractor: build.did, price: 2_100_000 });
      const tender = { lot, price: 2_100_000 };
      await expect(quoteWorks(client, await find(tilers, somsak), { trade: 'tiling', job, arbiters: w.arbiters, tender })).rejects.toThrow('не выигрывали');
      const q = await quoteWorks(client, await find(tilers, build), { trade: 'tiling', job, arbiters: w.arbiters, tender });
      expect(q.price.total.amount).toBe(2_100_000);
      expect(q.price.stages.map(s => s.amount)).toEqual([700_000, 1_400_000]);   // смета 20 000 + 40 000 приведена к ставке
      await orderWorks(client, q, { chain: w.chain });
      await settleTender(client, lot);
      await balanceIs(client.party!, c0 - 2_100_000);
      await balanceIs(somsak.node.party!, s1);
      await balanceIs(build.node.party!, b1 - q.arbiter.fee);              // задаток вернулся; в договоре — гарантия платы арбитру
    } finally { srv.stop(true); for (const c of [somsak, build]) c.bidder.stop(); }
  });
});

describe('перезапуск исполнителя', () => {
  test('заказ оплачен, пока исполнитель был не на связи с сетью: после подключения — работа оплачена, гарантия арбитру одна', async () => {
    await quiet();
    const q = await quoteWorks(me, await find(tilers, somsak), { trade: 'tiling', job: 'Санузел: снять плитку, трубы, новая плитка', arbiters: w.arbiters });
    somsak.node.stopWatching();
    const id = await orderWorks(me, q, { chain: w.chain });
    await me.party!.idle();
    expect(somsak.funded(id)).toBe(false);
    const own = (p: Party) => (p.deal(id)?.lines ?? []).filter(l => l?.funder === 'contractor');
    const party = await somsak.node.connectChain(w.chain);
    await new Promise<void>(r => { const check = () => { if (somsak.funded(id) && own(party).length) r(); }; party.on(check); check(); });
    // ещё одно подключение — снимок снова, но ничего не повторяется
    somsak.node.stopWatching();
    const again = await somsak.node.connectChain(w.chain);
    await Bun.sleep(1_000); await again.idle();
    expect(own(again)).toHaveLength(1);
    expect(somsak.funded(id)).toBe(true);
  });
});

describe('длинная работа: больше четырёх этапов (ADR 0094)', () => {
  test('вся сумма заблокирована сразу; после трёх этапов строка продолжения переносится в сделку продолжения, минуя заказчика', async () => {
    const coders: QueryTemplate = { schema: 'works', type: 'works.service', filters: [{ path: 'trade', op: 'eq', value: 'code' }, { path: 'remote', op: 'eq', value: true }] };
    const l0 = bal(lab.node.party!);
    const mine = (deal: string) => (me.party!.deal(deal)?.lines ?? []).filter(l => l?.funder === 'client' && l.opening);
    const q = await quoteWorks(me, await find(coders, lab), { trade: 'code', job: 'Интернет-магазин: каталог, корзина, оплата', arbiters: w.arbiters });
    expect(q.terms.stages).toHaveLength(3);
    expect(q.terms.next).toHaveLength(2);
    expect(q.price.next?.map(m => m.amount)).toEqual([4_000_00, 5_000_00]);
    const id = await orderWorks(me, q, { chain: w.chain });
    await lab.whenFunded(id);
    // вся сумма — у сети с самого начала: три этапа и строка продолжения
    expect(mine(id).map(l => l.opening!.cap)).toEqual([1_000_00, 2_000_00, 3_000_00, 9_000_00]);
    for (const k of [0, 1, 2]) { await doStage(lab, id, k); await acceptStage(me, id, k); }
    const next = await continueWorks(me, id, { arbiters: w.arbiters, chain: w.chain });
    await lab.whenFunded(next);
    // продолжение оплачено переносом из строки продолжения: заказчик ничего не блокировал заново
    expect(mine(id)[3]!.state).toBe('claimed');
    expect(mine(next).map(l => l.opening!.cap)).toEqual([4_000_00, 5_000_00]);
    for (const k of [0, 1]) { await doStage(lab, next, k); await acceptStage(me, next, k); }
    await Promise.all([closed(lab.node.party!, id), closed(lab.node.party!, next)]);
    await balanceIs(lab.node.party!, l0 + 15_000_00);
  }, 300_000);

  test('с задатком и гарантией: задаток — в первой сделке, удержание едет в продолжение со строкой и выплачивается после срока гарантии', async () => {
    const coders: QueryTemplate = { schema: 'works', type: 'works.service', filters: [{ path: 'trade', op: 'eq', value: 'code' }, { path: 'remote', op: 'eq', value: true }] };
    const l0 = bal(labPro.node.party!);
    const q = await quoteWorks(me, await find(coders, labPro), { trade: 'code', job: 'Интернет-магазин с гарантией', arbiters: w.arbiters, preliminary: true });
    expect([q.terms.stages.length, q.terms.next?.length]).toEqual([3, 2]);
    expect(q.price.retention?.amount).toBe(1_500_00);
    expect(q.terms.earnest?.amount).toBe(200_00);
    const counter = when(me.party!, e => e.kind === 'deposit' && e.change.role === 'contractor');
    const id = await orderWorks(me, q, { chain: w.chain });
    await counter;
    await payRest(me, id);
    await labPro.whenFunded(id);
    const mine = (deal: string) => (me.party!.deal(deal)?.lines ?? []).filter(l => l?.funder === 'client' && l.opening).map(l => l.opening!.cap);
    // задаток, остаток первого этапа, два этапа и строка продолжения: этапы 4 и 5 с удержанием (4 000 + 5 000 − 1 500 + 1 500)
    expect(mine(id).sort((a, b) => a - b)).toEqual([200_00, 800_00, 2_000_00, 3_000_00, 9_000_00]);
    for (const k of [0, 1, 2]) { await doStage(labPro, id, k); await acceptStage(me, id, k); }
    const next = await continueWorks(me, id, { arbiters: w.arbiters, chain: w.chain });
    await labPro.whenFunded(next);
    // в продолжении — этапы и удержание на гарантию
    expect(mine(next)).toEqual([4_000_00, 3_500_00, 1_500_00]);
    for (const k of [0, 1]) { await doStage(labPro, next, k); await acceptStage(me, next, k); }
    // претензий нет — после срока гарантии удержание исполнителю, сделки закрыты
    await Promise.all([closed(labPro.node.party!, id), closed(labPro.node.party!, next)]);
    await balanceIs(labPro.node.party!, l0 + 15_000_00);
  }, 300_000);
});