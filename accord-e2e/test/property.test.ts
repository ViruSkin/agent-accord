// Сквозные сценарии сферы «переход права» (ADR 0078, профиль property/v0): поиск объявлений, документ о собственности
// и свежая выписка реестра, обременение, полная цена с пошлиной и сбором; машина — передача встречей и регистрация
// сразу, деньги продавцу по факту реестра, старый документ отозван, новый у покупателя; квартира — арест до
// регистрации (отказ — всё назад), передача ключей без акта (покупатель не заявил — деньги продавцу), реестр не успел;
// спор о передаче — решает арбитр; предварительный договор с задатком (ADR 0079): остаток к сроку, не внёс — задаток
// продавцу, продавец передумал — задаток вдвое; вещь в залоге у банка (ADR 0080): долг гасится из цены, залог снимается
// той же регистрацией; отказ реестра — банку ничего, залог остаётся; покупка в кредит (ADR 0081): часть цены вносит
// банк покупателя, его залог ставится той же регистрацией; погашение по графику (ADR 0082): агент платит сам в момент
// платежа, погашен — залог снят; просрочка у банка, досрочно — остаток без процентов; обращение взыскания (ADR 0083):
// ордер суда, банк продаёт вещь, из цены — долг банку, остаток — бывшему владельцу; рассрочка продавца (ADR 0085).
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(180_000);
import { proximityPair, generateKeyPair, type HashId } from '../../accord-core/src/index.ts';
import { documentRevocation, type Party, type DealEvent } from '../../accord-chain/src/index.ts';
import type { Agent, Hit, QueryTemplate } from '../../accord-agent/src/index.ts';
import type { Seller, Listing } from '../../accord-node/examples/property/seller-service.ts';
import type { Lender } from '../../accord-node/examples/property/lender-service.ts';
import { startCredit, payInstallment, stopCreditTimers, onCreditProblem } from '../../accord-agent/examples/property/credit.ts';
import { quoteForeclosure, buyForeclosure } from '../../accord-agent/examples/property/buy.ts';
import { quoteLot, placeBid, onBidOutcome, stopBidTimers, type BidOutcome } from '../../accord-agent/src/auction.ts';
import { signWarrant } from '../../accord-core/src/index.ts';
import { quoteProperty, buyProperty, signHandover, collectTitle, disputeSale, payRest, withdrawSale } from '../../accord-agent/examples/property/buy.ts';
import { startPropertyWorld, CUR, type PropertyWorld } from '../src/property-world.ts';

const timing = { transport_ms: 8_000, land_ms: 12_000, handover_ms: 25_000 };
const phuket = { lat_e6: 7_880_000, lon_e6: 98_390_000 };
let w: PropertyWorld, me: Agent, somsak: Seller, motors: Seller, estate: Seller, crook: Seller, kata: Seller, rawai: Seller, bank: Lender;
const EARNEST = { bp: 1_000, due_ms: 12_000, counter_ms: 5_000 };
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });
const closed = (p: Party, id: string) => p.deal(id)?.closed ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'closed');
const bal = (p: Party) => p.wallet.balance(CUR);
async function balanceIs(p: Party, v: number, ms = 120_000) { await Promise.race([p.wallet.waitUntil(() => bal(p) === v), new Promise(r => setTimeout(r, ms))]); expect(bal(p)).toBe(v); }
const photos = (tag: string) => [1, 2].map(i => `sha256:${(tag + i).padEnd(64, '0').slice(0, 64).replace(/[^0-9a-f]/g, 'a')}`);
const all: QueryTemplate = { schema: 'property', type: 'property.listing', filters: [], near: { ...phuket, radius_m: 30_000 } };
const at = (dLat: number, dLon: number) => ({ lat_e6: phuket.lat_e6 + dLat, lon_e6: phuket.lon_e6 + dLon });
const money = (amount: number) => ({ amount, currency: CUR });
const quiet = () => Promise.all([me.party!, somsak.node.party!, motors.node.party!, estate.node.party!, kata.node.party!, w.transport.node.party!, w.land.node.party!].map(p => p.idle()));

async function find(property: string, q: QueryTemplate = all, author?: string): Promise<Hit> {
  const { hits } = await me.searchEverywhere(q);
  const h = hits.find(x => (x.record.body as { property: string }).property === property && (x.author === (author ?? x.author)) && x.author !== crook.did);
  if (!h) throw new Error(`объявление ${property} не найдено`);
  return h;
}
/** Купить и дождаться, когда реестр будет готов (всё внесено, заявка продавца есть). */
async function buyReady(property: string) {
  await quiet();
  const c = await quoteProperty(me, await find(property), { arbiters: w.arbiters });
  let ready!: (id: HashId) => void; const r = new Promise<HashId>(x => { ready = x; });
  const off = w.land.onReady(id => ready(id));
  const id = await buyProperty(me, c, { chain: w.chain });
  expect(await r).toBe(id);
  off();
  return { c, id };
}

beforeAll(async () => {
  w = await startPropertyWorld({ dir: new URL('../.test-data/property/', import.meta.url).pathname, timing });
  const car = (o: Partial<Omit<Listing, 'title' | 'price'>> & { property: string; description: string; price: number }): Omit<Listing, 'title'> =>
    ({ kind: 'vehicle', location: at(1_000, 1_000), ...o, price: money(o.price) });
  somsak = await w.addSeller('Сомсак', { kind: 'person', registry: 'transport', items: [
    car({ property: 'VIN-MR0FZ29G301234567', description: 'Toyota Hilux Revo 2.4, белый', price: 52_000_000, make: 'Toyota', model: 'Hilux Revo', year: 2021, mileage_km: 48_000 })] });
  motors = await w.addSeller('Phuket Motors', { kind: 'company', registry: 'transport', items: [
    car({ property: 'VIN-MLHJC9110N5100001', description: 'Honda PCX 160, серый', price: 8_900_000, make: 'Honda', model: 'PCX 160', year: 2022, mileage_km: 6_100, location: at(-2_000, 500) }),
    car({ property: 'VIN-MH3SG4610P0200002', description: 'Yamaha NMAX 155, чёрный', price: 9_500_000, make: 'Yamaha', model: 'NMAX', year: 2023, mileage_km: 2_300, location: at(-2_000, 500) })] });
  const flat = (n: number) => ({ property: `CHANOTE-83-0${n}`, kind: 'realty' as const, description: `Кондоминиум Kata Hills, кв. ${n}0${n}, 42 м²`, price: money(380_000_000), location: at(-8_000, -9_000), area_m2: 42 });
  estate = await w.addSeller('Andaman Estate', { kind: 'company', registry: 'land', items: [flat(1), flat(2), flat(3)] });
  // мошенник: показывает документ Сомсака на свою «такую же» машину
  crook = await w.addSeller('Перекуп', { kind: 'person', registry: 'transport', titleFrom: somsak, items: [
    car({ property: 'VIN-MR0FZ29G301234567', description: 'Toyota Hilux Revo 2.4, белый, срочно', price: 30_000_000, make: 'Toyota', model: 'Hilux Revo', year: 2021, mileage_km: 48_000 })] });
  // продаёт и по предварительному договору: задаток 10 %, остаток — через 12 с, встречный задаток — за 5 с
  kata = await w.addSeller('Kata Cars', { kind: 'company', registry: 'transport', earnest: EARNEST, funds: 30_000_000, items: [
    car({ property: 'VIN-JTEBU3FJ605000001', description: 'Toyota Fortuner 2.8, серый', price: 98_000_000, make: 'Toyota', model: 'Fortuner', year: 2022, mileage_km: 31_000, location: at(3_000, -1_000) }),
    car({ property: 'VIN-MMBJJKL10NH000002', description: 'Mitsubishi Pajero Sport, белый', price: 87_000_000, make: 'Mitsubishi', model: 'Pajero Sport', year: 2021, mileage_km: 55_000, location: at(3_000, -1_000) }),
    car({ property: 'VIN-MPATFS86JMT000003', description: 'Isuzu MU-X 1.9, чёрный', price: 79_000_000, make: 'Isuzu', model: 'MU-X', year: 2021, mileage_km: 62_000, location: at(3_000, -1_000) })] });
  // продавец, у которого байк и квартира в залоге у банка
  rawai = await w.addSeller('Нок', { kind: 'person', registry: 'transport', items: [
    car({ property: 'VIN-MLHJF5210K5000009', description: 'Honda ADV 150, красный', price: 6_500_000, make: 'Honda', model: 'ADV 150', year: 2019, mileage_km: 21_000, location: at(500, 2_000) })] });
  // кредит: до 80 % цены, 3 платежа раз в 4 с, 1 % за период на остаток, просрочка — через 4 с после срока (платёж с доказательством в сети идёт секунды)
  bank = await w.addLender('Siam Commercial Bank', { credit: { ltv_bp: 8_000, installments: 3, rate_bp: 100, period_ms: 4_000, grace_ms: 4_000 }, funds: 100_000_000 });
  w.pledge(bank, rawai, 'VIN-MLHJF5210K5000009', 4_200_000, 'кредит на байк, остаток долга');
  me = await w.addBuyer('Ирина', 1_500_000_000);
}, 300_000);
afterAll(() => { if (me) stopCreditTimers(me); w?.stop(); });

describe('переход права: поиск и проверки', () => {
  test('машины от 2021 года рядом находятся; полная цена — цена, пошлина и сбор реестра', async () => {
    const q: QueryTemplate = { ...all, filters: [{ path: 'kind', op: 'eq', value: 'vehicle' }, { path: 'year', op: 'range', min: 2021 }] };
    const found = (await me.searchEverywhere(q)).hits.map(h => (h.record.body as { property: string }).property);
    expect(new Set(found)).toEqual(new Set(['VIN-MR0FZ29G301234567', 'VIN-MLHJC9110N5100001', 'VIN-MH3SG4610P0200002', 'VIN-JTEBU3FJ605000001', 'VIN-MMBJJKL10NH000002', 'VIN-MPATFS86JMT000003']));
    const c = await quoteProperty(me, await find('VIN-MR0FZ29G301234567', q), { arbiters: w.arbiters });
    expect(c.seller).toBe(somsak.did);
    expect(c.registry.terms.statement.owner).toBe(somsak.did);
    expect(c.registry.terms.duty.amount).toBe(Math.floor(52_000_000 * 50 / 10_000));
    expect(c.total.amount).toBe(52_000_000 + c.registry.terms.duty.amount + c.registry.terms.fee.amount);
  });

  test('чужой документ о собственности — сделки нет', async () => {
    const hits = (await me.searchEverywhere(all)).hits.filter(h => h.author === crook.did);
    expect(hits.length).toBe(1);
    await expect(quoteProperty(me, hits[0]!, { arbiters: w.arbiters })).rejects.toThrow('документ о собственности');
  });

  test('байк в залоге у банка: выписка показывает обременение — сделки нет; залог снят — можно', async () => {
    const bank = generateKeyPair().did;
    w.transport.encumber('VIN-MLHJC9110N5100001', { kind: 'pledge', by: bank, note: 'автокредит, Krungthai' });
    await expect(quoteProperty(me, await find('VIN-MLHJC9110N5100001'), { arbiters: w.arbiters })).rejects.toThrow('обременение: pledge');
    w.transport.lift('VIN-MLHJC9110N5100001', 'pledge', bank);
    expect((await quoteProperty(me, await find('VIN-MLHJC9110N5100001'), { arbiters: w.arbiters })).total.currency).toBe(CUR);
  });
});

describe('переход права: машина', () => {
  test('передача встречей под акт, регистрация сразу: цена продавцу, пошлина и сбор реестру, документ — у покупателя', async () => {
    await quiet();
    const m0 = bal(me.party!), s0 = bal(somsak.node.party!), r0 = bal(w.transport.node.party!);
    const c = await quoteProperty(me, await find('VIN-MR0FZ29G301234567'), { arbiters: w.arbiters });
    const oldTitle = somsak.listings.get('VIN-MR0FZ29G301234567')!.title.document;
    const reg = when(me.party!, e => e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
    const id = await buyProperty(me, c, { chain: w.chain });
    await reg;
    // старый документ отозван в сети, в реестре владелец — покупатель
    expect(await documentRevocation(w.chain.url, oldTitle)).toBeTruthy();
    expect(w.transport.record('VIN-MR0FZ29G301234567')!.owner).toBe(me.did);
    const title = await collectTitle(me, id);
    expect(title.document.holder).toBe(me.did);
    // встреча: не тот объект — устройство не подпишет
    const wrong = { ...somsak.handoverAct(id, { items: ['2 ключа'], photos: photos('x') }), property: 'VIN-OTHER' };
    await expect(signHandover(me, id, wrong, proximityPair()[1])).rejects.toThrow('объект');
    const act = somsak.handoverAct(id, { items: ['2 ключа', 'сервисная книжка'], photos: photos('hilux'), mileage_km: 48_120 });
    const [door, phone] = proximityPair();
    const c1 = closed(me.party!, id);
    const [r] = await Promise.all([somsak.handOver(id, act, door), signHandover(me, id, act, phone)]);
    expect(r.ok).toBe(true);
    await c1;
    const rt = c.registry.terms;
    await balanceIs(me.party!, m0 - c.total.amount);
    await balanceIs(somsak.node.party!, s0 + c.terms.price.amount);
    await balanceIs(w.transport.node.party!, r0 + rt.fee.amount + rt.duty.amount);
    // продано: второй раз не продать
    await expect(quoteProperty(me, await find('VIN-MR0FZ29G301234567').catch(() => ({ author: somsak.did, url: null } as unknown as Hit)), { arbiters: w.arbiters })).rejects.toThrow();
  });
});

describe('переход права: спор о передаче', () => {
  test('байк записан, но привезли не таким, как в объявлении: покупатель не подписал акт, арбитр снизил цену — суд платит продавец', async () => {
    await quiet();
    const m0 = bal(me.party!), s0 = bal(motors.node.party!), a0 = bal(w.arbiter.a.node.party!);
    const c = await quoteProperty(me, await find('VIN-MH3SG4610P0200002'), { arbiters: w.arbiters });
    const reg = when(me.party!, e => e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
    const id = await buyProperty(me, c, { chain: w.chain });
    await reg;
    // в акте — царапины и пробег больше, чем в объявлении: покупатель встречу не подтверждает, а спорит до срока передачи
    motors.handoverAct(id, { items: ['1 ключ'], photos: photos('nmax-scratched'), mileage_km: 9_800 });
    expect((await disputeSale(me, id, 'пробег 9 800 вместо 2 300, царапины на облицовке — на фото акта')).status).toBe('open');
    const cut = 1_500_000, rt = c.registry.terms;
    const done = closed(me.party!, id);
    expect((await w.arbiter.a.rule(id, { amounts: { price: c.terms.price.amount - cut, fee: rt.fee.amount, duty: rt.duty.amount }, forfeit: ['seller'],
      reason: 'байк не соответствует объявлению: пробег и облицовка; цена снижена на ремонт и пробег' })).ok).toBe(true);
    await done;
    await balanceIs(w.arbiter.a.node.party!, a0 + c.arbiter.fee);
    await balanceIs(motors.node.party!, s0 + c.terms.price.amount - cut - c.arbiter.fee);
    await balanceIs(me.party!, m0 - c.total.amount + cut);
    expect(w.transport.record('VIN-MH3SG4610P0200002')!.owner).toBe(me.did);
  });
});

describe('переход права: предварительный договор и задаток (ADR 0079)', () => {
  /** Предварительный договор: задаток заблокирован, продавец внёс встречный задаток. */
  async function preliminary(property: string) {
    await quiet();
    const c = await quoteProperty(me, await find(property), { arbiters: w.arbiters, preliminary: true });
    expect(c.terms.earnest!.amount).toBe(Math.floor(c.terms.price.amount * EARNEST.bp / 10_000));
    const counter = when(me.party!, e => e.kind === 'deposit' && e.change.role === 'seller');
    const id = await buyProperty(me, c, { chain: w.chain });
    await counter;
    await Promise.all([me.party!.idle(), kata.node.party!.idle()]);
    return { c, id, E: c.terms.earnest!.amount };
  }

  test('задаток сейчас, остаток к сроку, затем регистрация и передача — продавцу вся цена, задаток в счёт цены', async () => {
    await Promise.all([me.party!, kata.node.party!].map(p => p.idle()));    // хвост расчётов — до замера
    const m0 = bal(me.party!), s0 = bal(kata.node.party!);
    const { c, id, E } = await preliminary('VIN-JTEBU3FJ605000001');
    await balanceIs(me.party!, m0 - E);
    const reg = when(me.party!, e => e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
    await payRest(me, id);
    await reg;
    const act = kata.handoverAct(id, { items: ['2 ключа', 'книжка'], photos: photos('fortuner'), mileage_km: 31_050 });
    const [door, phone] = proximityPair();
    const done = closed(me.party!, id);
    const [r] = await Promise.all([kata.handOver(id, act, door), signHandover(me, id, act, phone)]);
    expect(r.ok).toBe(true);
    await done;
    await balanceIs(me.party!, m0 - c.total.amount);
    await balanceIs(kata.node.party!, s0 + c.terms.price.amount);
    expect(w.transport.record('VIN-JTEBU3FJ605000001')!.owner).toBe(me.did);
  });

  test('покупатель не внёс остаток к сроку — задаток продавцу, встречный задаток вернулся', async () => {
    await Promise.all([me.party!, kata.node.party!].map(p => p.idle()));    // хвост расчётов — до замера
    const m0 = bal(me.party!), s0 = bal(kata.node.party!);
    const { id, E } = await preliminary('VIN-MMBJJKL10NH000002');
    await closed(me.party!, id);
    await balanceIs(me.party!, m0 - E);
    await balanceIs(kata.node.party!, s0 + E);
  });

  test('продавец передумал до оплаты остатка — покупателю задаток вдвое', async () => {
    await Promise.all([me.party!, kata.node.party!].map(p => p.idle()));    // хвост расчётов — до замера
    const m0 = bal(me.party!), s0 = bal(kata.node.party!);
    const { id, E } = await preliminary('VIN-MPATFS86JMT000003');
    const done = closed(me.party!, id);
    expect((await kata.withdraw(id, 'нашёлся покупатель дороже')).ok).toBe(true);
    await done;
    await balanceIs(me.party!, m0 + E);
    await balanceIs(kata.node.party!, s0 - E);
    // после отказа отказаться ещё раз покупателю уже нечего
    await expect(withdrawSale(me, id, 'поздно')).rejects.toThrow();
  });
});

describe('переход права: квартира (реестр проверяет человеком)', () => {
  test('арест после сделки, до регистрации: реестр отказал — покупателю всё назад', async () => {
    await Promise.all([me.party!, estate.node.party!].map(p => p.idle()));    // хвост расчётов — до замера
    const m0 = bal(me.party!), s0 = bal(estate.node.party!);
    const { id } = await buyReady('CHANOTE-83-01');
    w.land.encumber('CHANOTE-83-01', { kind: 'arrest', by: generateKeyPair().did, note: 'ордер суда по делу о долгах застройщика' });
    const c = closed(me.party!, id);
    expect((await w.land.register(id)).ok).toBe(true);    // факт refused
    await c;
    await balanceIs(me.party!, m0);
    await balanceIs(estate.node.party!, s0);
    expect(w.land.record('CHANOTE-83-01')!.owner).toBe(estate.did);
  });

  test('зарегистрировано, ключи отданы без акта, покупатель к сроку передачи не заявил — цена продавцу', async () => {
    await quiet();                                                     // хвост расчётов прошлого теста — до замера
    const m0 = bal(me.party!), s0 = bal(estate.node.party!), r0 = bal(w.land.node.party!);
    const { c, id } = await buyReady('CHANOTE-83-02');
    const reg = when(me.party!, e => e.escrow === id && e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
    expect((await w.land.register(id)).ok).toBe(true);
    await reg;                                                         // факт дошёл до агента — документ можно забирать
    expect((await collectTitle(me, id)).document.holder).toBe(me.did);
    await closed(me.party!, id);
    await balanceIs(me.party!, m0 - c.total.amount);
    await balanceIs(estate.node.party!, s0 + c.terms.price.amount);
    await balanceIs(w.land.node.party!, r0 + c.registry.terms.fee.amount + c.registry.terms.duty.amount);
  });

  test('реестр не записал к своему сроку — всё назад само', async () => {
    await quiet();
    const m0 = bal(me.party!), s0 = bal(estate.node.party!);
    const { id } = await buyReady('CHANOTE-83-03');
    await closed(me.party!, id);
    await balanceIs(me.party!, m0);
    await balanceIs(estate.node.party!, s0);
  });
});

describe('переход права: вещь в залоге у банка (ADR 0080)', () => {
  test('байк в кредите: долг банку из цены, остаток продавцу; залог снят той же регистрацией', async () => {
    await Promise.all([me.party!, rawai.node.party!, bank.node.party!, w.transport.node.party!].map(p => p.idle()));
    const m0 = bal(me.party!), s0 = bal(rawai.node.party!), b0 = bal(bank.node.party!);
    const c = await quoteProperty(me, await find('VIN-MLHJF5210K5000009'), { arbiters: w.arbiters });
    expect(c.lender?.terms.payoff.amount).toBe(4_200_000);
    expect(c.registry.terms.statement.encumbrances.map(e => e.kind)).toEqual(['pledge']);
    const reg = when(me.party!, e => e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
    const id = await buyProperty(me, c, { chain: w.chain });
    await reg;
    expect(w.transport.record('VIN-MLHJF5210K5000009')!.owner).toBe(me.did);
    expect(w.transport.record('VIN-MLHJF5210K5000009')!.encumbrances).toEqual([]);
    expect(bank.loan('VIN-MLHJF5210K5000009')!.repaid).toBe(id);
    await balanceIs(bank.node.party!, b0 + 4_200_000);                // банку — по факту реестра, не дожидаясь передачи
    const act = rawai.handoverAct(id, { items: ['ключ', 'книжка'], photos: photos('adv') });
    const [door, phone] = proximityPair();
    const done = closed(me.party!, id);
    await Promise.all([rawai.handOver(id, act, door), signHandover(me, id, act, phone)]);
    await done;
    await balanceIs(me.party!, m0 - c.total.amount);
    await balanceIs(rawai.node.party!, s0 + 6_500_000 - 4_200_000);
  });

  test('квартира в ипотеке, до регистрации — арест: отказ реестра, всё назад, банку ничего, залог остаётся', async () => {
    const homes = await w.addSeller('Rawai Homes', { kind: 'company', registry: 'land', items: [
      { property: 'CHANOTE-83-77', kind: 'realty', description: 'Таунхаус Rawai, 96 м²', price: money(250_000_000), location: at(-6_000, 4_000), area_m2: 96 }] });
    w.pledge(bank, homes, 'CHANOTE-83-77', 180_000_000, 'ипотека');
    await Promise.all([me.party!, homes.node.party!, bank.node.party!, w.land.node.party!].map(p => p.idle()));
    const m0 = bal(me.party!), b0 = bal(bank.node.party!);
    const c = await quoteProperty(me, await find('CHANOTE-83-77'), { arbiters: w.arbiters });
    let ready!: (id: HashId) => void; const r = new Promise<HashId>(x => { ready = x; });
    const off = w.land.onReady(id => ready(id));
    const id = await buyProperty(me, c, { chain: w.chain });
    expect(await r).toBe(id);                                         // готово только после факта банка payoff_locked
    off();
    w.land.encumber('CHANOTE-83-77', { kind: 'arrest', by: generateKeyPair().did, note: 'ордер суда по долгу продавца' });
    const done = closed(me.party!, id);
    expect((await w.land.register(id))!.ok).toBe(true);
    await done;
    await balanceIs(me.party!, m0);
    expect(bal(bank.node.party!)).toBe(b0);
    expect(w.land.record('CHANOTE-83-77')!.owner).toBe(homes.did);
    expect(w.land.record('CHANOTE-83-77')!.encumbrances.map(e => e.kind).sort()).toEqual(['arrest', 'pledge']);
    expect(bank.loan('CHANOTE-83-77')!.repaid).toBeUndefined();
  });
});

const credit = (amount: number, lender = bank) => ({ bank: lender.did, url: w.lenderUrl(lender), amount });
const loanRepaid = (property: string, lender = bank) => new Promise<void>(r => lender.onRepaid(p => { if (p === property) r(); }));
/** Купить машину в кредит у нового продавца и дождаться регистрации. */
async function buyOnCredit(name: string, vin: string, price: number, loan: number, lender = bank) {
  const s = await w.addSeller(name, { kind: 'company', registry: 'transport', items: [
    { property: vin, kind: 'vehicle', description: `${name}: машина`, price: money(price), location: at(1_500, -500), year: 2019 }] });
  await Promise.all([me.party!, s.node.party!, lender.node.party!, w.transport.node.party!].map(p => p.idle()));
  const c = await quoteProperty(me, await find(vin), { arbiters: w.arbiters, credit: credit(loan, lender) });
  const reg = when(me.party!, e => e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
  const id = await buyProperty(me, c, { chain: w.chain });
  await reg;
  return { s, c, id };
}

describe('переход права: покупка в кредит (ADR 0081)', () => {
  test('машина в кредит: банк вносит 80 % цены, покупатель — остальное; регистрация ставит залог банка', async () => {
    const chalong = await w.addSeller('Chalong Auto', { kind: 'company', registry: 'transport', items: [
      { property: 'VIN-MRHGM6650LP000010', kind: 'vehicle', description: 'Honda City 1.0 Turbo, синий', price: money(12_000_000), location: at(1_500, -500), make: 'Honda', model: 'City', year: 2020, mileage_km: 40_000 }] });
    await expect(quoteProperty(me, await find('VIN-MRHGM6650LP000010'), { arbiters: w.arbiters, credit: credit(10_800_000) })).rejects.toThrow('80%');
    await Promise.all([me.party!, chalong.node.party!, bank.node.party!, w.transport.node.party!].map(p => p.idle()));
    const m0 = bal(me.party!), s0 = bal(chalong.node.party!), b0 = bal(bank.node.party!);
    const c = await quoteProperty(me, await find('VIN-MRHGM6650LP000010'), { arbiters: w.arbiters, credit: credit(9_600_000) });
    const reg = when(me.party!, e => e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
    const id = await buyProperty(me, c, { chain: w.chain });
    await reg;
    const rec = w.transport.record('VIN-MRHGM6650LP000010')!;
    expect(rec.owner).toBe(me.did);
    expect(rec.encumbrances.map(e => [e.kind, e.by])).toEqual([['pledge', bank.did]]);
    expect(bank.loan('VIN-MRHGM6650LP000010')!.borrower).toBe(me.did);
    const act = chalong.handoverAct(id, { items: ['2 ключа'], photos: photos('city') });
    const [door, phone] = proximityPair();
    const done = closed(me.party!, id);
    await Promise.all([chalong.handOver(id, act, door), signHandover(me, id, act, phone)]);
    await done;
    await balanceIs(me.party!, m0 - (c.total.amount - 9_600_000));
    await balanceIs(bank.node.party!, b0 - 9_600_000);
    await balanceIs(chalong.node.party!, s0 + 12_000_000);
  });
});

describe('переход права: погашение кредита по графику (ADR 0082)', () => {
  test('агент платит сам в момент каждого платежа; последний — банк снимает залог', async () => {
    // отсрочка длиннее, чем у общего банка: проверяется, что агент платит сам, а не скорость доказательств под нагрузкой
    const patient = await w.addLender('Kasikorn Bank', { credit: { ltv_bp: 8_000, installments: 3, rate_bp: 100, period_ms: 4_000, grace_ms: 60_000 }, funds: 100_000_000 });
    const { c, id } = await buyOnCredit('Patong Cars', 'VIN-MNTBB7A90L0000021', 10_000_000, 6_000_000, patient);
    const sched = c.credit!.terms.schedule;
    expect(sched.principal).toEqual([2_000_000, 2_000_000, 2_000_000]);
    expect(sched.amounts).toEqual([2_060_000, 2_040_000, 2_020_000]);   // 1 % на остаток долга
    await Promise.all([me.party!, patient.node.party!].map(p => p.idle()));    // хвост расчётов — до замера
    const m0 = bal(me.party!), b0 = bal(patient.node.party!);
    const repaid = loanRepaid('VIN-MNTBB7A90L0000021', patient);
    const problems: string[] = []; onCreditProblem(p => problems.push(p.reason));
    startCredit(me, id, { autopay: true });
    await repaid;
    expect(problems).toEqual([]);
    expect(patient.loan('VIN-MNTBB7A90L0000021')!.credit!.overdue).toEqual([]);
    expect(w.transport.record('VIN-MNTBB7A90L0000021')!.encumbrances).toEqual([]);
    await balanceIs(me.party!, m0 - 6_120_000);
    await balanceIs(patient.node.party!, b0 + 6_120_000);
  });

  test('без автоплатежа: платёж просрочен — банк видит сразу; досрочно — остаток долга без процентов, залог снят', async () => {
    const { id } = await buyOnCredit('Karon Motors', 'VIN-MR2K29F30L0000022', 8_000_000, 6_000_000);
    const overdue = new Promise<number>(r => bank.onOverdue(o => { if (o.property === 'VIN-MR2K29F30L0000022') r(o.k); }));
    startCredit(me, id, { autopay: false });
    expect(await overdue).toBe(0);
    // не по порядку банк не берёт
    await expect(payInstallment(me, id, 1)).rejects.toThrow('платить нужно платёж 1');
    await payInstallment(me, id, 0);
    await Promise.all([me.party!].map(p => p.idle()));    // хвост расчётов — до замера
    const m0 = bal(me.party!);
    const repaid = loanRepaid('VIN-MR2K29F30L0000022');
    await payInstallment(me, id, 'rest');
    await repaid;
    await balanceIs(me.party!, m0 - 4_000_000);
    expect(bank.loan('VIN-MR2K29F30L0000022')!.payoff.amount).toBe(0);
    expect(w.transport.record('VIN-MR2K29F30L0000022')!.encumbrances).toEqual([]);
  });
});

describe('переход права: обращение взыскания (ADR 0083)', () => {
  test('просрочка — ордер суда — банк продаёт: долг банку, остаток бывшему владельцу, вещь — новому покупателю', async () => {
    const VIN = 'VIN-MHFJW8EM0L0000023';
    const { id } = await buyOnCredit('Kathu Trucks', VIN, 9_000_000, 6_000_000);
    const overdue = new Promise<number>(r => bank.onOverdue(o => { if (o.property === VIN) r(o.k); }));
    startCredit(me, id, { autopay: false });
    expect(await overdue).toBe(0);
    const order = (issuer: ReturnType<typeof generateKeyPair>) => signWarrant(issuer, { to: w.transport.did, scope: { order: { action: 'foreclose', object: VIN, for: bank.did } }, reason: 'просрочка по кредиту, решение суда', ttlMs: 86_400_000 });
    // ордер не от суда, которому подчиняется реестр, — не исполняется
    await expect(bank.foreclose(VIN, order(generateKeyPair()) as never, { price: 7_500_000 })).rejects.toThrow();
    await bank.foreclose(VIN, order(w.court) as never, { price: 7_500_000 });
    expect(w.transport.record(VIN)!.encumbrances.map(e => e.kind).sort()).toEqual(['foreclosure', 'pledge']);
    // владелец сам продать уже не может: в выписке взыскание
    const ann = await w.addBuyer('Анна', 100_000_000);
    await Promise.all([me.party!, ann.party!, bank.node.party!, w.transport.node.party!].map(p => p.idle()));
    const m0 = bal(me.party!), a0 = bal(ann.party!), b0 = bal(bank.node.party!);
    const c = await quoteForeclosure(ann, { bank: bank.did, url: w.lenderUrl(bank), property: VIN, courts: [w.court.did] });
    expect(c.terms.debt.amount).toBe(6_000_000);
    const reg = when(ann.party!, e => e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
    const sid = await buyForeclosure(ann, c, { chain: w.chain });
    await reg;
    const rec = w.transport.record(VIN)!;
    expect(rec.owner).toBe(ann.did);
    expect(rec.encumbrances).toEqual([]);
    expect(bank.loan(VIN)!.foreclosed).toBe(sid);
    await balanceIs(bank.node.party!, b0 + 6_000_000);
    await balanceIs(me.party!, m0 + 1_500_000);                        // остаток цены — бывшему владельцу
    await balanceIs(ann.party!, a0 - c.total.amount);
  });
});

describe('переход права: торги при взыскании (ADR 0084)', () => {
  test('закрытые ставки: выигрывает наибольшая раскрытая; нераскрывший теряет задаток; победитель выкупает по своей цене', async () => {
    const VIN = 'VIN-MPATFR86JLT000024';
    const { id } = await buyOnCredit('Rawai Trucks', VIN, 9_000_000, 6_000_000);
    const overdue = new Promise<number>(r => bank.onOverdue(o => { if (o.property === VIN) r(o.k); }));
    startCredit(me, id, { autopay: false });
    await overdue;
    // участники — до открытия лота: паспорт выдаётся не мгновенно, а приём ставок ограничен
    const [bob, carl, dave] = await Promise.all(['Боб', 'Карл', 'Дейв'].map(n => w.addBuyer(n, 50_000_000)));
    const warrant = signWarrant(w.court, { to: w.transport.did, scope: { order: { action: 'foreclose', object: VIN, for: bank.did } }, reason: 'просрочка по кредиту', ttlMs: 86_400_000 });
    const lot = (await bank.foreclose(VIN, warrant as never, { auction: { deposit: 500_000, close_ms: 20_000, reveal_ms: 6_000, pay_ms: 60_000, min_price: 7_000_000 } }))!;
    await Promise.all([me, bob, carl, dave].map(a => a!.party!.idle()).concat([bank.node.party!.idle()]));
    const m0 = bal(me.party!), b0 = bal(bank.node.party!), [bob0, carl0, dave0] = [bob, carl, dave].map(a => bal(a!.party!));
    const outcomes = new Map<string, BidOutcome>();
    const settled = new Promise<void>(r => onBidOutcome(o => { outcomes.set(o.deal, o); if (outcomes.size === 2) r(); }));
    const result = new Promise<unknown>(r => bank.auction.onResult(r));
    const bid = async (a: Agent, amount: number, reveal = true) => placeBid(a, await quoteLot(a, { organizer: bank.did, url: w.lenderUrl(bank), lot }), { amount, chain: w.chain, arbiters: w.arbiters, reveal });
    await expect(bid(bob!, 6_500_000)).rejects.toThrow('не меньше');
    const [bobBid, carlBid] = [await bid(bob!, 8_500_000), await bid(carl!, 7_800_000)];
    await bid(dave!, 9_000_000, false);                                 // самая высокая, но не раскрыта
    await result;
    await settled;
    expect(outcomes.get(bobBid)).toMatchObject({ ok: true, won: true, price: 8_500_000 });
    expect(outcomes.get(carlBid)).toMatchObject({ ok: true, won: false });
    // проигравший не выкупит: котировку получает только победитель
    await expect(quoteForeclosure(carl!, { bank: bank.did, url: w.lenderUrl(bank), property: VIN, courts: [w.court.did] })).rejects.toThrow('выиграл другой');
    const c = await quoteForeclosure(bob!, { bank: bank.did, url: w.lenderUrl(bank), property: VIN, courts: [w.court.did], credit: 500_000 });
    expect(c.terms.price.amount).toBe(8_500_000);
    expect(c.total.amount - c.registry.terms.fee.amount - c.registry.terms.duty.amount).toBe(8_000_000);   // задаток зачтён в долг
    const reg = when(bob!.party!, e => e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
    await buyForeclosure(bob!, c, { chain: w.chain });
    await reg;
    expect(w.transport.record(VIN)!.owner).toBe(bob!.did);
    await balanceIs(bob!.party!, bob0 - c.total.amount - 500_000);     // задаток ушёл банку в счёт цены
    await balanceIs(carl!.party!, carl0);
    await balanceIs(dave!.party!, dave0 - 500_000);
    await balanceIs(bank.node.party!, b0 + 6_000_000 + 500_000);
    await balanceIs(me.party!, m0 + 2_500_000);
    for (const a of [bob, carl, dave]) stopBidTimers(a!);
  });
});

describe('переход права: рассрочка от продавца (ADR 0085)', () => {
  test('первый взнос сразу, остаток продавцу по графику; залог у продавца до последнего платежа', async () => {
    const VIN = 'VIN-MLHKF1130M5000025';
    const nai = await w.addSeller('Nai Harn Motors', { kind: 'company', registry: 'transport', installments: { down_bp: 3_000, installments: 3, rate_bp: 100, period_ms: 8_000, grace_ms: 8_000 }, items: [
      { property: VIN, kind: 'vehicle', description: 'Honda Click 160, белый', price: money(3_000_000), location: at(800, 800), year: 2019 }] });
    await expect(quoteProperty(me, await find(VIN), { arbiters: w.arbiters, installments: 2_500_000 })).rejects.toThrow('первый взнос');
    await Promise.all([me.party!, nai.node.party!, w.transport.node.party!].map(p => p.idle()));
    const m0 = bal(me.party!), s0 = bal(nai.node.party!);
    const c = await quoteProperty(me, await find(VIN), { arbiters: w.arbiters, installments: 2_000_000 });
    const sched = c.terms.installments!.schedule, paidTotal = sched.amounts.reduce((a, b) => a + b, 0);
    const reg = when(me.party!, e => e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
    const id = await buyProperty(me, c, { chain: w.chain });
    await reg;
    expect(w.transport.record(VIN)!.encumbrances.map(e => [e.kind, e.by])).toEqual([['pledge', nai.did]]);
    // график — от регистрации: агент начинает платить сразу
    const repaid = new Promise<void>(r => nai.desk.onRepaid(p => { if (p === VIN) r(); }));
    startCredit(me, id, { autopay: true });
    const act = nai.handoverAct(id, { items: ['ключ'], photos: photos('click') });
    const [door, phone] = proximityPair();
    await Promise.all([nai.handOver(id, act, door), signHandover(me, id, act, phone)]);
    await closed(me.party!, id);
    await repaid;
    expect(w.transport.record(VIN)!.encumbrances).toEqual([]);
    expect(nai.desk.loan(VIN)!.credit!.overdue).toEqual([]);
    await balanceIs(me.party!, m0 - (c.total.amount - 2_000_000) - paidTotal);
    await balanceIs(nai.node.party!, s0 + 1_000_000 + paidTotal);
  });

  test('просрочка — продавец сам обращает взыскание по ордеру суда и продаёт с торгов: долг ему, остаток владельцу', async () => {
    const VIN = 'VIN-MLHKF1130M5000026';
    const kata = await w.addSeller('Kata Scooters', { kind: 'company', registry: 'transport', installments: { down_bp: 3_000, installments: 3, rate_bp: 100, period_ms: 3_000, grace_ms: 2_000 }, items: [
      { property: VIN, kind: 'vehicle', description: 'Yamaha NMAX, серый', price: money(3_000_000), location: at(810, 800), year: 2021 }] });
    const c = await quoteProperty(me, await find(VIN), { arbiters: w.arbiters, installments: 2_000_000 });
    const reg = when(me.party!, e => e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
    const id = await buyProperty(me, c, { chain: w.chain });
    await reg;
    const overdue = new Promise<number>(r => kata.desk.onOverdue(o => { if (o.property === VIN) r(o.k); }));
    startCredit(me, id, { autopay: false });                           // покупатель не платит
    const act = kata.handoverAct(id, { items: ['ключ'], photos: photos('nmax') });
    const [door, phone] = proximityPair();
    await Promise.all([kata.handOver(id, act, door), signHandover(me, id, act, phone)]);
    await closed(me.party!, id);
    await overdue;
    const warrant = signWarrant(w.court, { to: w.transport.did, scope: { order: { action: 'foreclose', object: VIN, for: kata.did } }, reason: 'просрочка по рассрочке', ttlMs: 86_400_000 });
    const [eric, fred] = await Promise.all(['Эрик', 'Фред'].map(n => w.addBuyer(n, 10_000_000)));   // до открытия лота
    const lot = (await kata.desk.foreclose(VIN, warrant as never, { auction: { deposit: 100_000, close_ms: 15_000, reveal_ms: 5_000, pay_ms: 60_000 } }))!;
    expect(w.transport.record(VIN)!.encumbrances.map(e => e.kind).sort()).toEqual(['foreclosure', 'pledge']);
    await Promise.all([me, eric, fred].map(a => a!.party!.idle()).concat([kata.node.party!.idle()]));
    const m0 = bal(me.party!), k0 = bal(kata.node.party!), [e0, f0] = [eric, fred].map(a => bal(a!.party!));
    const outcomes = new Map<string, BidOutcome>();
    const settled = new Promise<void>(r => onBidOutcome(o => { outcomes.set(o.deal, o); if (outcomes.size === 2) r(); }));
    const url = w.sellerUrl(kata);
    const bid = async (a: Agent, amount: number) => placeBid(a, await quoteLot(a, { organizer: kata.did, url, lot }), { amount, chain: w.chain, arbiters: w.arbiters });
    await expect(bid(eric!, 1_500_000)).rejects.toThrow('не меньше');  // не ниже долга
    const ericBid = await bid(eric!, 2_600_000); await bid(fred!, 2_300_000);
    await settled;
    expect(outcomes.get(ericBid)).toMatchObject({ ok: true, won: true, price: 2_600_000 });
    const q = await quoteForeclosure(eric!, { bank: kata.did, url, property: VIN, courts: [w.court.did], credit: 100_000 });
    const reg2 = when(eric!.party!, e => e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
    // реестр не на связи с сетью, пока покупатель вносит залог: доказанную сумму он узнаёт из снимка после подключения
    w.transport.node.stopWatching();
    const fid = await buyForeclosure(eric!, q, { chain: w.chain });
    await eric!.party!.idle();
    expect(w.transport.record(VIN)!.owner).not.toBe(eric!.did);
    await w.transport.node.connectChain(w.chain);
    expect((await reg2).escrow).toBe(fid);
    expect(w.transport.record(VIN)!.owner).toBe(eric!.did);
    expect(w.transport.record(VIN)!.encumbrances).toEqual([]);
    await balanceIs(eric!.party!, e0 - q.total.amount - 100_000);
    await balanceIs(fred!.party!, f0);
    await balanceIs(kata.node.party!, k0 + 2_000_000);
    await balanceIs(me.party!, m0 + 600_000);
    for (const a of [eric, fred]) stopBidTimers(a!);
  });
});

describe('перезапуск продавца', () => {
  test('покупатель оплатил, пока продавец был не на связи с сетью: после подключения — гарантия, заявка в реестр, регистрация', async () => {
    const PROP = 'VIN-MLHKF1130M5000031';
    const tuk = await w.addSeller('Tuk Garage', { kind: 'company', registry: 'transport', items: [
      { property: PROP, kind: 'vehicle', location: phuket, description: 'Honda Click 125, красный', price: { amount: 5_500_000, currency: CUR }, make: 'Honda', model: 'Click 125', year: 2022, mileage_km: 9_000 }] });
    const c = await quoteProperty(me, await find(PROP), { arbiters: w.arbiters });
    tuk.node.stopWatching();
    const reg = when(me.party!, e => e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
    const id = await buyProperty(me, c, { chain: w.chain });
    await me.party!.idle();
    expect(w.transport.record(PROP)!.owner).toBe(tuk.did);
    const party = await tuk.node.connectChain(w.chain);
    expect((await reg).escrow).toBe(id);
    expect(w.transport.record(PROP)!.owner).toBe(me.did);
    tuk.node.stopWatching();
    const again = await tuk.node.connectChain(w.chain);
    await Bun.sleep(1_000); await again.idle();
    expect((again.deal(id)?.lines ?? []).filter(l => l?.funder === 'seller')).toHaveLength(1);
    void party;
    tuk.stop(); tuk.node.stopWatching();
  });
});
