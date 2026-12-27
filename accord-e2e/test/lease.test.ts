// Сквозные сценарии сферы «аренда жилья» (ADR 0037, профиль lease/v0): поиск, право сдавать по документу о
// собственности, договор с первым месяцем и залогом, акты заселения и выезда со встречей жильца, регулярная оплата —
// агент платит сам разовым триггером в день оплаты, долг при выезде — из залога по акту, «не заселили», спор об ущербе.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { proximityPair, type HashId, type MeetingToken, type ProximityLink } from '../../accord-core/src/index.ts';
import type { Party, DealEvent } from '../../accord-chain/src/index.ts';
import type { Agent, Hit } from '../../accord-agent/src/index.ts';
import type { Landlord } from '../../accord-node/examples/lease/landlord-service.ts';
import { quoteLease, signLease, signCheckin, signMoveout, checkMoveout, stopAutopay, payMonth, disputeLease, lease, stopTimers, giveNotice, quoteRenewal } from '../../accord-agent/examples/lease/lease.ts';
import { startLeaseWorld, CUR, type LeaseWorld } from '../src/lease-world.ts';
import { quoteLot, placeBid, resumeBids, onBidOutcome, stopBidTimers, disputeBid, type BidOutcome } from '../../accord-agent/src/auction.ts';
import { Auctioneer, auctionFindings, type BidFact } from '../../accord-core/src/index.ts';
import { nodeAuctionHost } from '../../accord-node/src/auction.ts';

const timing = { checkin_ms: 15_000, period_ms: 8_000, claim_ms: 4_000, end_grace_ms: 6_000 };
const near = { lat_e6: 7_890_000, lon_e6: 98_300_000 };
const RENT = 1_500_000, DEPOSIT = 1_500_000;
let w: LeaseWorld, me: Agent, somchai: Landlord, homes: Landlord, crook: Landlord, patong: Landlord;
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });
const closed = (p: Party, id: string) => p.deal(id)?.closed ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'closed');
const bal = (p: Party) => p.wallet.balance(CUR);
async function balanceIs(p: Party, v: number, ms = 120_000) { await Promise.race([p.wallet.waitUntil(() => bal(p) === v), new Promise(r => setTimeout(r, ms))]); expect(bal(p)).toBe(v); }
const quiet = () => Promise.all([me.party!, somchai.node.party!, homes.node.party!, patong.node.party!, w.arbiter.a.node.party!].map(p => p.idle()));
const photos = (tag: string) => [1, 2, 3].map(i => `sha256:${(tag + i).padEnd(64, '0').slice(0, 64).replace(/[^0-9a-f]/g, 'a')}`);
const meters = { power_kwh: 10_250, water_m3: 341 };

async function find(unit: string): Promise<Hit> {
  const { hits } = await me.searchEverywhere({ schema: 'lease', type: 'lease.unit', filters: [], near: { ...near, radius_m: 20_000 } });
  return hits.find(h => (h.record.body as { unit: string }).unit === unit)!;
}
/** Встреча под акт по ближнему каналу: устройство хозяина вызывает, устройство жильца подтверждает только проверенный акт. */
async function meetAct(host: (l: ProximityLink) => Promise<{ ok: boolean }>, tenant: (l: ProximityLink) => Promise<MeetingToken | null>) {
  const [door, phone] = proximityPair();
  const [r] = await Promise.all([host(door), tenant(phone)]);
  return r;
}
/** Договор и заселение: хозяин внёс гарантию платы арбитру, жилец подписал акт заселения. */
async function leaseAndMoveIn(l: Landlord, unit: string, months: number, autopay = true) {
  await quiet();
  const q = await quoteLease(me, await find(unit), { months, arbiters: w.arbiters });
  const g = when(l.node.party!, e => e.kind === 'deposit' && e.change.role === 'landlord');
  const id = await signLease(me, q, { chain: w.chain, autopay });
  await g;
  const act = l.checkinAct(id, { photos: photos('in' + unit), meters, keys: 2 });
  expect((await meetAct(x => l.checkIn(id, act, x), x => signCheckin(me, id, act, unit, x))).ok).toBe(true);
  return { q, id };
}

beforeAll(async () => {
  w = await startLeaseWorld({ dir: new URL('../.test-data/lease/', import.meta.url).pathname, timing });
  somchai = await w.addLandlord('Сомчай', { kind: 'private', units: [
    { id: 'PKT-KATA-12A', kind: 'apartment', rooms: 1, area_m2: 38, rent: { amount: RENT, currency: CUR }, deposit: { amount: DEPOSIT, currency: CUR }, location: { lat_e6: 7_891_000, lon_e6: 98_301_000 }, furnished: true }] });
  homes = await w.addLandlord('Andaman Homes', { kind: 'company', units: [
    { id: 'PKT-RAWAI-H7', kind: 'house', rooms: 3, area_m2: 120, rent: { amount: RENT, currency: CUR }, deposit: { amount: DEPOSIT, currency: CUR }, location: { lat_e6: 7_895_000, lon_e6: 98_305_000 }, furnished: false },
    { id: 'PKT-CHALONG-R2', kind: 'room', rooms: 1, area_m2: 18, rent: { amount: RENT, currency: CUR }, deposit: { amount: DEPOSIT, currency: CUR }, location: { lat_e6: 7_896_000, lon_e6: 98_306_000 }, furnished: true }] });
  // сдаёт чужую квартиру: показывает документ о собственности Сомчая
  crook = await w.addLandlord('Ловкач', { kind: 'private', titleFrom: somchai, units: [
    { id: 'PKT-KATA-12B', kind: 'apartment', rooms: 1, area_m2: 38, rent: { amount: 900_000, currency: CUR }, deposit: { amount: 300_000, currency: CUR }, location: { lat_e6: 7_891_000, lon_e6: 98_301_000 }, furnished: true }] });
  // досрочный выезд: предупредить за два месяца, без предупреждения — неустойка три месяца
  patong = await w.addLandlord('Patong Suites', { kind: 'company', early_exit: { notice_ms: 2 * timing.period_ms, penalty_months: 3 }, units: [
    { id: 'PKT-PATONG-5', kind: 'apartment', rooms: 1, area_m2: 40, rent: { amount: RENT, currency: CUR }, deposit: { amount: 6_000_000, currency: CUR }, location: { lat_e6: 7_893_000, lon_e6: 98_302_000 }, furnished: true },
    { id: 'PKT-PATONG-6', kind: 'apartment', rooms: 1, area_m2: 40, rent: { amount: RENT, currency: CUR }, deposit: { amount: DEPOSIT, currency: CUR }, location: { lat_e6: 7_893_500, lon_e6: 98_302_500 }, furnished: true }] });
  me = await w.addTenant('tenant', 60_000_000);
}, 240_000);
afterAll(() => { if (me) stopTimers(me); w?.stop(); });

describe('1. поиск и право сдавать', () => {
  test('жильё рядом — у частника и у агентства', async () => {
    const { hits } = await me.searchEverywhere({ schema: 'lease', type: 'lease.unit', filters: [{ path: 'furnished', op: 'eq', value: true }], near: { ...near, radius_m: 20_000 } });
    expect(hits.map(h => (h.record.body as { unit: string }).unit).sort()).toEqual(['PKT-CHALONG-R2', 'PKT-KATA-12A', 'PKT-KATA-12B', 'PKT-PATONG-5', 'PKT-PATONG-6']);
  });
  test('чужой документ о собственности — агент договор не заключает', async () => {
    await expect(quoteLease(me, await find('PKT-KATA-12B'), { months: 3, arbiters: w.arbiters })).rejects.toThrow('право сдавать не подтверждено');
  });
});

describe('2. регулярная оплата', () => {
  test('3 месяца: агент сам платит каждый месяц в день оплаты, выезд без долга — залог вернулся', async () => {
    await quiet();
    const p0 = bal(me.party!), l0 = bal(somchai.node.party!);
    const { q, id } = await leaseAndMoveIn(somchai, 'PKT-KATA-12A', 3);
    expect(q.address).toBe('Phuket, PKT-KATA-12A');
    // месяцы 2 и 3 — без человека: разовые триггеры по сроку из договора
    await balanceIs(somchai.node.party!, l0 + 3 * RENT - q.arbiter.fee);
    expect(somchai.paid(id)).toEqual([0, 1, 2]);
    expect(lease(me, id)!.paid).toEqual([0, 1, 2]);
    const act = somchai.moveoutAct(id, { photos: photos('out12A'), meters, keys: 2 });
    expect(act.debt).toBe(0);
    const c = closed(me.party!, id);
    expect((await meetAct(x => somchai.checkOut(id, act, x), x => signMoveout(me, id, act, 'PKT-KATA-12A', x))).ok).toBe(true);
    await c;
    await balanceIs(somchai.node.party!, l0 + 3 * RENT);   // гарантия арбитру вернулась
    await balanceIs(me.party!, p0 - 3 * RENT);             // залог вернулся
  });

  test('человек отключил автоплатёж и съехал во втором месяце: долг за месяц — из залога по акту', async () => {
    await quiet();
    const p0 = bal(me.party!), l0 = bal(homes.node.party!);
    const { id } = await leaseAndMoveIn(homes, 'PKT-RAWAI-H7', 3);
    stopAutopay(me, id);
    await new Promise(r => setTimeout(r, timing.period_ms + 1_500));   // начался второй месяц, никто не заплатил
    expect(homes.paid(id)).toEqual([0]);
    const act = homes.moveoutAct(id, { photos: photos('outH7'), meters, keys: 3 });
    expect([act.months_due, act.months_paid, act.debt]).toEqual([2, 1, RENT]);
    const c = closed(me.party!, id);
    expect((await meetAct(x => homes.checkOut(id, act, x), x => signMoveout(me, id, act, 'PKT-RAWAI-H7', x))).ok).toBe(true);
    await expect(payMonth(me, id, 2)).rejects.toThrow('закончен');
    await c;
    await balanceIs(homes.node.party!, l0 + 2 * RENT);
    await balanceIs(me.party!, p0 - 2 * RENT);
  });
});

describe('3. сроки и спор', () => {
  test('хозяин не заселил в срок — первый месяц и залог вернулись', async () => {
    await quiet();
    const p0 = bal(me.party!), l0 = bal(homes.node.party!);
    const q = await quoteLease(me, await find('PKT-CHALONG-R2'), { months: 2, arbiters: w.arbiters });
    const id = await signLease(me, q, { chain: w.chain, autopay: false });
    await closed(me.party!, id);
    await balanceIs(me.party!, p0);
    await balanceIs(homes.node.party!, l0);
  });

  test('ущерб в акте выезда, жилец не согласен: акт не подписан, арбитр решил — залог жильцу, суд платит хозяин', async () => {
    await quiet();
    const p0 = bal(me.party!), l0 = bal(homes.node.party!), a0 = bal(w.arbiter.a.node.party!);
    const { q, id } = await leaseAndMoveIn(homes, 'PKT-CHALONG-R2', 1);
    const act = homes.moveoutAct(id, { photos: photos('outR2'), meters, keys: 1, damage: 500_000, damage_note: 'пятно на диване' });
    expect(() => checkMoveout(me, id, act, 'PKT-CHALONG-R2')).toThrow('ущерб');
    expect((await disputeLease(me, id, 'пятно есть на фото акта заселения')).status).toBe('open');
    const c = closed(me.party!, id);
    expect((await w.arbiter.a.rule(id, { amounts: { rent: RENT, deposit: 0 }, forfeit: ['landlord'], reason: 'пятно было при заселении: фото акта' })).ok).toBe(true);
    await c;
    await balanceIs(w.arbiter.a.node.party!, a0 + q.arbiter.fee);
    await balanceIs(homes.node.party!, l0 + RENT - q.arbiter.fee);
    await balanceIs(me.party!, p0 - RENT);
  });
});

describe('4. досрочный выезд и продление', () => {
  /** Выезд сразу после заселения: акт по правилам из котировки, агент сам пересчитывает долг. */
  async function moveOutNow(id: HashId, unit: string) {
    const act = patong.moveoutAct(id, { photos: photos('out' + unit), meters, keys: 2 });
    const c = closed(me.party!, id);
    expect((await meetAct(x => patong.checkOut(id, act, x), x => signMoveout(me, id, act, unit, x))).ok).toBe(true);
    await c;
    return act;
  }

  test('съехал без предупреждения в первый месяц договора на 4: неустойка 3 месяца из залога', async () => {
    await quiet();
    const p0 = bal(me.party!), l0 = bal(patong.node.party!);
    const { q, id } = await leaseAndMoveIn(patong, 'PKT-PATONG-5', 4, false);
    expect(q.terms.early_exit).toEqual({ notice_ms: 2 * timing.period_ms, penalty_months: 3 });
    const act = await moveOutNow(id, 'PKT-PATONG-5');
    expect([act.months_due, act.months_paid, act.debt]).toEqual([4, 1, 3 * RENT]);
    await balanceIs(patong.node.party!, l0 + 4 * RENT);
    await balanceIs(me.party!, p0 - 4 * RENT);
  });

  test('предупредил заранее: платит только до конца срока предупреждения — меньше неустойки', async () => {
    await quiet();
    const p0 = bal(me.party!), l0 = bal(patong.node.party!);
    const { id } = await leaseAndMoveIn(patong, 'PKT-PATONG-5', 4, false);
    const heard = when(patong.node.party!, e => e.escrow === id && e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'notice');
    await giveNotice(me, id, 'переезжаю в Бангкок');
    await heard;                                                 // хозяин узнал о предупреждении сразу
    const act = await moveOutNow(id, 'PKT-PATONG-5');
    expect(act.months_due).toBeGreaterThanOrEqual(2);
    expect(act.months_due).toBeLessThan(4);
    await balanceIs(patong.node.party!, l0 + act.months_due! * RENT);
    await balanceIs(me.party!, p0 - act.months_due! * RENT);
  });

  test('продление по новой цене: новый договор с конца прежнего, смена — одна встреча (выезд по старому, заселение по новому)', async () => {
    await quiet();
    const p0 = bal(me.party!), l0 = bal(patong.node.party!);
    const { id } = await leaseAndMoveIn(patong, 'PKT-PATONG-6', 1, false);
    patong.units.get('PKT-PATONG-6')!.rent = { amount: 1_600_000, currency: CUR };   // хозяин поднял цену
    const r = await quoteRenewal(me, id, { months: 1, arbiters: w.arbiters });
    expect(r.price.rent.amount).toBe(1_600_000);
    expect(Date.parse(r.terms.from)).toBe(Date.parse(lease(me, id)!.from) + timing.period_ms);
    const g = when(patong.node.party!, e => e.kind === 'deposit' && e.change.role === 'landlord' && e.escrow !== id);
    const nid = await signLease(me, r, { chain: w.chain, autopay: false });
    await g;
    // в день смены: акт выезда по прежнему договору (долга нет) и акт заселения по новому
    const out = patong.moveoutAct(id, { photos: photos('renew-out'), meters, keys: 2 });
    expect(out.debt).toBe(0);
    const c = closed(me.party!, id);
    expect((await meetAct(x => patong.checkOut(id, out, x), x => signMoveout(me, id, out, 'PKT-PATONG-6', x))).ok).toBe(true);
    const inn = patong.checkinAct(nid, { photos: photos('renew-in'), meters, keys: 2 });
    expect((await meetAct(x => patong.checkIn(nid, inn, x), x => signCheckin(me, nid, inn, 'PKT-PATONG-6', x))).ok).toBe(true);
    await c;                                                     // прежний залог вернулся по сроку претензии
    await expect(quoteRenewal(me, id, { months: 1, arbiters: w.arbiters })).rejects.toThrow();
    const out2 = patong.moveoutAct(nid, { photos: photos('renew-out2'), meters, keys: 2 });
    const c2 = closed(me.party!, nid);
    expect((await meetAct(x => patong.checkOut(nid, out2, x), x => signMoveout(me, nid, out2, 'PKT-PATONG-6', x))).ok).toBe(true);
    await c2;
    await balanceIs(patong.node.party!, l0 + RENT + 1_600_000);
    await balanceIs(me.party!, p0 - RENT - 1_600_000);
  });
});

describe('торги на право аренды (ADR 0084)', () => {
  test('ставка — цена месяца: договор только с победителем по его цене, задаток зачтён в первый месяц, проигравшему — назад', async () => {
    const UNIT = 'PKT-KAMALA-3';
    const kamala = await w.addLandlord('Kamala Villas', { kind: 'company', units: [
      { id: UNIT, kind: 'house', rooms: 2, area_m2: 90, rent: { amount: RENT, currency: CUR }, deposit: { amount: DEPOSIT, currency: CUR }, location: { lat_e6: 7_894_000, lon_e6: 98_303_000 }, furnished: true }] });
    const [ann, bob] = await Promise.all([w.addTenant('auction-ann', 20_000_000), w.addTenant('auction-bob', 20_000_000)]);   // до открытия лота
    const lot = await kamala.startAuction(UNIT, { months: 2, min_rent: RENT, deposit: 200_000, close_ms: 15_000, reveal_ms: 5_000, pay_ms: 60_000, indexer: w.indexer.ix.did });
    const hit = await find(UNIT);
    expect((hit.record.body as { auction?: { lot: string; months: number } }).auction).toMatchObject({ lot, months: 2 });
    // до итога договор не заключить
    await expect(quoteLease(ann, hit, { months: 2, arbiters: w.arbiters })).rejects.toThrow('с торгов');
    await Promise.all([ann.party!, bob.party!, kamala.node.party!].map(p => p.idle()));
    const [a0, b0] = [bal(ann.party!), bal(bob.party!)];
    const outcomes = new Map<string, BidOutcome>();
    const done = new Promise<void>(r => onBidOutcome(o => { outcomes.set(o.deal, o); if (outcomes.size === 2) r(); }));
    const url = hit.url!;
    const bid = async (a: Agent, amount: number) => placeBid(a, await quoteLot(a, { organizer: kamala.did, url, lot }), { amount, chain: w.chain, arbiters: w.arbiters });
    await expect(bid(ann, RENT - 1)).rejects.toThrow('не меньше');
    const annBid = await bid(ann, 1_800_000), bobBid = await bid(bob, 1_650_000);
    await done;
    expect(outcomes.get(annBid)).toMatchObject({ ok: true, won: true, price: 1_800_000 });
    expect(outcomes.get(bobBid)).toMatchObject({ ok: true, won: false });
    await expect(quoteLease(bob, hit, { months: 2, arbiters: w.arbiters, auction: { lot, price: 1_650_000, credit: 200_000 } })).rejects.toThrow('выиграл другой');
    const q = await quoteLease(ann, hit, { months: 2, arbiters: w.arbiters, auction: { lot, price: 1_800_000, credit: 200_000 } });
    expect(q.price.rent.amount).toBe(1_800_000);
    const g = when(kamala.node.party!, e => e.kind === 'deposit' && e.change.role === 'landlord');
    const id = await signLease(ann, q, { chain: w.chain, autopay: false });
    await g;
    const act = kamala.checkinAct(id, { photos: photos('kamala'), meters, keys: 2 });
    const [door, phone] = proximityPair();
    const [r] = await Promise.all([kamala.checkIn(id, act, door), signCheckin(ann, id, act, UNIT, phone)]);
    expect(r.ok).toBe(true);
    await balanceIs(bob.party!, b0);
    // первый месяц — ставка целиком: 1 600 000 при заключении + 200 000 задатка; залог за жильё — в эскроу
    await balanceIs(ann.party!, a0 - 1_800_000 - DEPOSIT);
    await kamala.node.party!.wallet.waitUntil(() => !!kamala.auction.state(lot)?.credited);
    expect(kamala.auction.state(lot)).toMatchObject({ bought: true, credited: true });
    for (const a of [ann, bob]) { stopBidTimers(a); stopTimers(a); }
  });
});

describe('резерв торгов (ADR 0084)', () => {
  test('победитель не выкупил к сроку: его задаток — организатору, лот — следующему по его ставке, задаток резерва зачтён', async () => {
    const UNIT = 'PKT-NAIHARN-5';
    const naiharn = await w.addLandlord('Nai Harn Residence', { kind: 'company', units: [
      { id: UNIT, kind: 'apartment', rooms: 2, area_m2: 70, rent: { amount: RENT, currency: CUR }, deposit: { amount: DEPOSIT, currency: CUR }, location: { lat_e6: 7_778_000, lon_e6: 98_305_000 }, furnished: true }] });
    const [ann, bob, cat] = await Promise.all([w.addTenant('reserve-ann', 20_000_000), w.addTenant('reserve-bob', 20_000_000), w.addTenant('reserve-cat', 20_000_000)]);
    const lot = await naiharn.startAuction(UNIT, { months: 2, min_rent: RENT, deposit: 200_000, close_ms: 15_000, reveal_ms: 5_000, pay_ms: 15_000, reserve: 1, indexer: w.indexer.ix.did });
    const hit = await find(UNIT);
    await Promise.all([ann.party!, bob.party!, cat.party!, naiharn.node.party!].map(p => p.idle()));
    const [a0, b0, c0] = [bal(ann.party!), bal(bob.party!), bal(cat.party!)];
    const outcomes = new Map<string, BidOutcome[]>();
    let seen = 0, onCount: (() => void) | null = null;
    onBidOutcome(o => { outcomes.set(o.deal, [...(outcomes.get(o.deal) ?? []), o]); seen++; onCount?.(); });
    const count = (n: number) => new Promise<void>(r => { onCount = () => { if (seen >= n) r(); }; onCount(); });
    const url = hit.url!;
    const bid = async (a: Agent, amount: number) => placeBid(a, await quoteLot(a, { organizer: naiharn.did, url, lot }), { amount, chain: w.chain, arbiters: w.arbiters });
    const annBid = await bid(ann, 1_800_000), bobBid = await bid(bob, 1_650_000), catBid = await bid(cat, 1_550_000);
    await count(3);
    expect(outcomes.get(annBid)![0]).toMatchObject({ ok: true, won: true, price: 1_800_000 });
    expect(outcomes.get(bobBid)![0]).toMatchObject({ ok: true, won: false, reserve: 1 });
    expect(outcomes.get(catBid)![0]).toMatchObject({ ok: true, won: false });
    await balanceIs(cat.party!, c0);                                   // не в резерве — задаток назад сразу
    // резерв договор не заключит, пока лот у победителя
    await expect(quoteLease(bob, hit, { months: 2, arbiters: w.arbiters, auction: { lot, price: 1_650_000, credit: 200_000 } })).rejects.toThrow('выиграл другой');
    // Аня передумала: срок выкупа вышел — лот предложен Бобу по его ставке, агент сверил порядок итога
    await count(4);
    expect(outcomes.get(bobBid)![1]).toMatchObject({ ok: true, won: true, price: 1_650_000 });
    await balanceIs(ann.party!, a0 - 200_000);
    const q = await quoteLease(bob, hit, { months: 2, arbiters: w.arbiters, auction: { lot, price: 1_650_000, credit: 200_000 } });
    expect(q.price.rent.amount).toBe(1_650_000);
    const g = when(naiharn.node.party!, e => e.kind === 'deposit' && e.change.role === 'landlord');
    const id = await signLease(bob, q, { chain: w.chain, autopay: false });
    await g;
    const act = naiharn.checkinAct(id, { photos: photos('naiharn'), meters, keys: 2 });
    const [door, phone] = proximityPair();
    const [r] = await Promise.all([naiharn.checkIn(id, act, door), signCheckin(bob, id, act, UNIT, phone)]);
    expect(r.ok).toBe(true);
    await balanceIs(bob.party!, b0 - 1_650_000 - DEPOSIT);
    await naiharn.node.party!.wallet.waitUntil(() => !!naiharn.auction.state(lot)?.credited);
    expect(naiharn.auction.state(lot)).toMatchObject({ credited: true, offer: { deal: bobBid, rank: 1, price: 1_650_000 } });
    for (const a of [ann, bob, cat]) { stopBidTimers(a); stopTimers(a); }
    naiharn.stop();
  });
});

describe('перезапуск организатора торгов (ADR 0084)', () => {
  test('организатор лежал, пока шли раскрытия: после подъёма — раскрытия из сети, итог сразу; повтор отметок агенту не мешает', async () => {
    const UNIT = 'PKT-RAWAI-2';
    const rawai = await w.addLandlord('Rawai Homes', { kind: 'company', units: [
      { id: UNIT, kind: 'apartment', rooms: 1, area_m2: 40, rent: { amount: RENT, currency: CUR }, deposit: { amount: DEPOSIT, currency: CUR }, location: { lat_e6: 7_776_000, lon_e6: 98_325_000 }, furnished: true }] });
    const [ann, bob] = await Promise.all([w.addTenant('restart-ann', 20_000_000), w.addTenant('restart-bob', 20_000_000)]);
    const lot = await rawai.startAuction(UNIT, { months: 2, min_rent: RENT, deposit: 200_000, close_ms: 15_000, reveal_ms: 5_000, pay_ms: 60_000 });
    await Promise.all([ann.party!, bob.party!, rawai.node.party!].map(p => p.idle()));
    const b0 = bal(bob.party!);
    const outcomes: BidOutcome[] = [];
    const done = new Promise<void>(r => onBidOutcome(o => { if (o.deal === annBid || o.deal === bobBid) outcomes.push(o); if (outcomes.length === 2) r(); }));
    const url = String(rawai.node.config().public_url);
    const bid = async (a: Agent, amount: number) => placeBid(a, await quoteLot(a, { organizer: rawai.did, url, lot }), { amount, chain: w.chain, arbiters: w.arbiters });
    let annBid = '', bobBid = '';
    annBid = await bid(ann, 1_750_000); bobBid = await bid(bob, 1_700_000);
    // организатор упал: триггер итога пропал, события сделок торгов никто не разбирает
    const live = rawai.auction;
    live.stop();
    (rawai as unknown as { auction: unknown }).auction = { isDeal: (id: string) => live.isDeal(id), escrow: async () => {}, stop() {} };
    const party = rawai.node.party!;
    await new Promise<void>(r => { const check = () => { if ([annBid, bobBid].every(id => (party.deal(id)?.facts ?? []).some(f => f.event === 'reveal'))) r(); }; party.on(check); check(); });
    expect(Object.values(live.state(lot)!.bids).every(b => b.amount === undefined)).toBe(true);   // раскрытий организатор не видел
    await Bun.sleep(Math.max(0, Date.parse(live.state(lot)!.lot.closes_at) + 5_000 + 1_000 - Date.now()));
    expect(outcomes).toHaveLength(0);
    // поднялся: тот же хозяин, та же папка
    const fresh = new Auctioneer(nodeAuctionHost(rawai.node), { chains: [w.chain.did], arbiters: rawai.opts.arbiters });
    (rawai as unknown as { auction: Auctioneer }).auction = fresh;
    await fresh.resume();
    await done;
    expect(outcomes.find(o => o.deal === annBid)).toMatchObject({ ok: true, won: true, price: 1_750_000 });
    expect(outcomes.find(o => o.deal === bobBid)).toMatchObject({ ok: true, won: false });
    await balanceIs(bob.party!, b0);
    // участник после перезапуска перечитывает факты сделки — уже разобранные отметки не повторяются
    resumeBids(ann);
    expect(outcomes).toHaveLength(2);
    for (const a of [ann, bob]) { stopBidTimers(a); stopTimers(a); }
    fresh.stop();
  });
});

describe('перезапуск хозяина жилья посреди выкупа (ADR 0084)', () => {
  test('договор с победителем оплачен, пока узел был не на связи: после подключения — снимок сделок, выкуп отмечен, резерву лот не предлагается', async () => {
    const UNIT = 'PKT-KARON-9';
    const karon = await w.addLandlord('Karon Living', { kind: 'company', units: [
      { id: UNIT, kind: 'apartment', rooms: 1, area_m2: 42, rent: { amount: RENT, currency: CUR }, deposit: { amount: DEPOSIT, currency: CUR }, location: { lat_e6: 7_845_000, lon_e6: 98_294_000 }, furnished: true }] });
    const [ann, bob] = await Promise.all([w.addTenant('relink-ann', 20_000_000), w.addTenant('relink-bob', 20_000_000)]);
    const lot = await karon.startAuction(UNIT, { months: 2, min_rent: RENT, deposit: 200_000, close_ms: 15_000, reveal_ms: 5_000, pay_ms: 30_000, reserve: 1, indexer: w.indexer.ix.did });
    const hit = await find(UNIT);
    const outcomes: BidOutcome[] = [];
    let annBid = '', bobBid = '';
    const done = new Promise<void>(r => onBidOutcome(o => { if (o.deal === annBid || o.deal === bobBid) outcomes.push(o); if (outcomes.length === 2) r(); }));
    const bid = async (a: Agent, amount: number) => placeBid(a, await quoteLot(a, { organizer: karon.did, url: hit.url!, lot }), { amount, chain: w.chain, arbiters: w.arbiters });
    annBid = await bid(ann, 1_700_000); bobBid = await bid(bob, 1_600_000);
    await done;
    expect(outcomes.find(o => o.deal === bobBid)).toMatchObject({ ok: true, reserve: 1 });
    const q = await quoteLease(ann, hit, { months: 2, arbiters: w.arbiters, auction: { lot, price: 1_700_000, credit: 200_000 } });
    // узел хозяина потерял связь с сетью: оплату Ани он не увидит
    karon.node.stopWatching();
    const id = await signLease(ann, q, { chain: w.chain, autopay: false });
    await ann.party!.idle();
    expect(karon.auction.state(lot)?.bought).toBeFalsy();
    // снова на связи: снимок открытых сделок — оплата первого месяца, выкуп отмечен, гарантия арбитру внесена один раз
    const party = await karon.node.connectChain(w.chain);
    const guarantees = (p: typeof party) => (p.deal(id)?.lines ?? []).filter(l => l?.payout === 2 && l.funder === 'landlord');
    await new Promise<void>(r => { const check = () => { if (karon.auction.state(lot)?.bought && guarantees(party).length) r(); }; party.on(check); check(); });
    // второй снимок (ещё одно подключение) ничего не повторяет
    karon.node.stopWatching();
    const again = await karon.node.connectChain(w.chain);
    await Bun.sleep(1_000); await again.idle();
    expect(guarantees(again)).toHaveLength(1);
    // срок выкупа победителя прошёл — резерву ничего не предложено
    const lapse = Date.parse(karon.auction.state(lot)!.lot.closes_at) + 5_000 + 30_000 + 2_000;
    await Bun.sleep(Math.max(0, lapse - Date.now()));
    expect(karon.auction.state(lot)?.offer).toBeUndefined();
    expect(outcomes.filter(o => o.deal === bobBid)).toHaveLength(1);
    for (const a of [ann, bob]) { stopBidTimers(a); stopTimers(a); }
    karon.stop(); karon.node.stopWatching();
  }, 180_000);
});

describe('спор по итогу торгов (ADR 0084)', () => {
  test('организатор отметил выигравшим не того: агент видит по подписанному итогу, арбитр по фактам сети — задаток назад, арбитру платит организатор', async () => {
    const UNIT = 'PKT-SURIN-8';
    const surin = await w.addLandlord('Surin Homes', { kind: 'company', units: [
      { id: UNIT, kind: 'apartment', rooms: 1, area_m2: 45, rent: { amount: RENT, currency: CUR }, deposit: { amount: DEPOSIT, currency: CUR }, location: { lat_e6: 7_897_000, lon_e6: 98_307_000 }, furnished: true }] });
    // нечестный организатор: итог подписан честно, а отметки won и lost он меняет местами (через своего хозяина)
    const honest = nodeAuctionHost(surin.node);
    const swapped = new Auctioneer({ ...honest, get did() { return honest.did; }, fact: (id, event, data, role) => honest.fact(id, event === 'won' ? 'lost' : event === 'lost' ? 'won' : event, data, role) },
      { chains: [w.chain.did], arbiters: surin.opts.arbiters });
    (surin as unknown as { auction: Auctioneer }).auction = swapped;
    const [ann, bob] = await Promise.all([w.addTenant('dispute-ann', 20_000_000), w.addTenant('dispute-bob', 20_000_000)]);
    const lot = await surin.startAuction(UNIT, { months: 2, min_rent: RENT, deposit: 200_000, close_ms: 15_000, reveal_ms: 5_000, pay_ms: 60_000 });
    await Promise.all([ann.party!, bob.party!, surin.node.party!, w.arbiter.a.node.party!].map(p => p.idle()));
    const [a0, b0, s0, r0] = [bal(ann.party!), bal(bob.party!), bal(surin.node.party!), bal(w.arbiter.a.node.party!)];
    const outcomes = new Map<string, BidOutcome>();
    const done = new Promise<void>(r => onBidOutcome(o => { outcomes.set(o.deal, o); if (outcomes.size === 2) r(); }));
    const url = String(surin.node.config().public_url);
    const bid = async (a: Agent, amount: number) => placeBid(a, await quoteLot(a, { organizer: surin.did, url, lot }), { amount, chain: w.chain, arbiters: w.arbiters });
    const annBid = await bid(ann, 1_900_000), bobBid = await bid(bob, 1_600_000);
    await done;
    // агенты сверили подписанный итог: отметки не сходятся
    expect(outcomes.get(bobBid)).toMatchObject({ ok: false, errors: [expect.stringContaining('отметил «won»')] });
    expect(outcomes.get(annBid)).toMatchObject({ ok: false });
    // Бобу грозит потеря задатка («выиграл и не взял»): спор до срока выкупа
    await disputeBid(bob, bobBid, 'организатор отметил меня победителем, а по его же итогу выиграла другая ставка');
    const arb = w.arbiter.a;
    await arb.node.party!.wallet.waitUntil(() => (arb.node.party!.deal(bobBid)?.facts ?? []).some(f => f.event === 'disputed'));
    const offer = arb.node.deals().deal(bobBid)!.agreement.offer;
    const findings = auctionFindings({ organizer: surin.did, lot, deal: bobBid, commit: (offer.terms as { commit: string }).commit, facts: arb.node.party!.deal(bobBid)!.facts as unknown as BidFact[] });
    expect(findings.join(' ')).toMatch(/отметил «won», а по его же итогу ставка проиграла/);
    await surin.node.party!.wallet.waitUntil(() => surin.node.party!.myLines(bobBid).some(l => l.payout === 1));   // гарантия организатора внесена
    await arb.rule(bobBid, { amounts: { deposit: 0 }, forfeit: ['organizer'], reason: findings.join('; ') });
    const fee = arbiterFee(offer);
    await balanceIs(bob.party!, b0);
    await balanceIs(ann.party!, a0);
    await balanceIs(surin.node.party!, s0 - fee);
    await balanceIs(w.arbiter.a.node.party!, r0 + fee);
    for (const a of [ann, bob]) { stopBidTimers(a); stopTimers(a); }
    surin.stop(); swapped.stop();
  });
});
const arbiterFee = (offer: { roles: Record<string, string>; quotes: { issuer: string; terms: unknown }[] }) => (offer.quotes.find(q => q.issuer === offer.roles.arbiter)!.terms as { fee: { amount: number } }).fee.amount;
