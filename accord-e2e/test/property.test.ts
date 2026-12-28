// End-to-end scenarios of the "title transfer" sphere (ADR 0078, profile property/v0): searching listings, the title document
// and a fresh registry statement, an encumbrance, the full price with duty and fee; a car — handed over at a meeting and registered
// at once, money to the seller on the registry's fact, the old document revoked, the buyer has the new one; an apartment — an arrest before
// registration (refusal — everything back), keys handed over without an act (the buyer did not object — money to the seller), the registry was late;
// a dispute about the handover is ruled by the arbiter; a preliminary agreement with earnest money (ADR 0079): the balance by the deadline, not paid — the earnest money
// goes to the seller, the seller changed their mind — the earnest money doubled; an item pledged to a bank (ADR 0080): the debt is repaid from the price, the pledge is lifted
// by the same registration; the registry refused — nothing to the bank, the pledge stays; buying on credit (ADR 0081): part of the price is paid by
// the buyer's bank, its pledge is set by the same registration; repayment on schedule (ADR 0082): the agent pays by itself at the moment
// of the installment, repaid — the pledge is lifted; the bank sees an overdue one, early repayment — the balance without interest; foreclosure (ADR 0083):
// a court order, the bank sells the item, from the price — the debt to the bank, the rest to the former owner; seller installments (ADR 0085).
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
  if (!h) throw new Error(`listing ${property} not found`);
  return h;
}
/** Buy and wait until the registry is ready (everything is paid in, the seller's application is there). */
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
  somsak = await w.addSeller('Somsak', { kind: 'person', registry: 'transport', items: [
    car({ property: 'VIN-MR0FZ29G301234567', description: 'Toyota Hilux Revo 2.4, white', price: 52_000_000, make: 'Toyota', model: 'Hilux Revo', year: 2021, mileage_km: 48_000 })] });
  motors = await w.addSeller('Phuket Motors', { kind: 'company', registry: 'transport', items: [
    car({ property: 'VIN-MLHJC9110N5100001', description: 'Honda PCX 160, grey', price: 8_900_000, make: 'Honda', model: 'PCX 160', year: 2022, mileage_km: 6_100, location: at(-2_000, 500) }),
    car({ property: 'VIN-MH3SG4610P0200002', description: 'Yamaha NMAX 155, black', price: 9_500_000, make: 'Yamaha', model: 'NMAX', year: 2023, mileage_km: 2_300, location: at(-2_000, 500) })] });
  const flat = (n: number) => ({ property: `CHANOTE-83-0${n}`, kind: 'realty' as const, description: `Kata Hills condominium, apt ${n}0${n}, 42 m²`, price: money(380_000_000), location: at(-8_000, -9_000), area_m2: 42 });
  estate = await w.addSeller('Andaman Estate', { kind: 'company', registry: 'land', items: [flat(1), flat(2), flat(3)] });
  // a fraudster: shows Somsak's document for their own car "just like it"
  crook = await w.addSeller('Reseller', { kind: 'person', registry: 'transport', titleFrom: somsak, items: [
    car({ property: 'VIN-MR0FZ29G301234567', description: 'Toyota Hilux Revo 2.4, white, urgent', price: 30_000_000, make: 'Toyota', model: 'Hilux Revo', year: 2021, mileage_km: 48_000 })] });
  // also sells under a preliminary agreement: earnest money 10%, the balance in 12 s, the counter-earnest within 5 s
  kata = await w.addSeller('Kata Cars', { kind: 'company', registry: 'transport', earnest: EARNEST, funds: 30_000_000, items: [
    car({ property: 'VIN-JTEBU3FJ605000001', description: 'Toyota Fortuner 2.8, grey', price: 98_000_000, make: 'Toyota', model: 'Fortuner', year: 2022, mileage_km: 31_000, location: at(3_000, -1_000) }),
    car({ property: 'VIN-MMBJJKL10NH000002', description: 'Mitsubishi Pajero Sport, white', price: 87_000_000, make: 'Mitsubishi', model: 'Pajero Sport', year: 2021, mileage_km: 55_000, location: at(3_000, -1_000) }),
    car({ property: 'VIN-MPATFS86JMT000003', description: 'Isuzu MU-X 1.9, black', price: 79_000_000, make: 'Isuzu', model: 'MU-X', year: 2021, mileage_km: 62_000, location: at(3_000, -1_000) })] });
  // a seller whose bike and apartment are pledged to a bank
  rawai = await w.addSeller('Nok', { kind: 'person', registry: 'transport', items: [
    car({ property: 'VIN-MLHJF5210K5000009', description: 'Honda ADV 150, red', price: 6_500_000, make: 'Honda', model: 'ADV 150', year: 2019, mileage_km: 21_000, location: at(500, 2_000) })] });
  // credit: up to 80% of the price, 3 installments every 4 s, 1% per period on the balance, overdue 4 s after the deadline (a payment with a proof takes seconds in the network)
  bank = await w.addLender('Siam Commercial Bank', { credit: { ltv_bp: 8_000, installments: 3, rate_bp: 100, period_ms: 4_000, grace_ms: 4_000 }, funds: 100_000_000 });
  w.pledge(bank, rawai, 'VIN-MLHJF5210K5000009', 4_200_000, 'bike loan, outstanding debt');
  me = await w.addBuyer('Irina', 1_500_000_000);
}, 300_000);
afterAll(() => { if (me) stopCreditTimers(me); w?.stop(); });

describe('title transfer: search and checks', () => {
  test('cars from 2021 on nearby are found; the full price is the price, the duty and the registry fee', async () => {
    const q: QueryTemplate = { ...all, filters: [{ path: 'kind', op: 'eq', value: 'vehicle' }, { path: 'year', op: 'range', min: 2021 }] };
    const found = (await me.searchEverywhere(q)).hits.map(h => (h.record.body as { property: string }).property);
    expect(new Set(found)).toEqual(new Set(['VIN-MR0FZ29G301234567', 'VIN-MLHJC9110N5100001', 'VIN-MH3SG4610P0200002', 'VIN-JTEBU3FJ605000001', 'VIN-MMBJJKL10NH000002', 'VIN-MPATFS86JMT000003']));
    const c = await quoteProperty(me, await find('VIN-MR0FZ29G301234567', q), { arbiters: w.arbiters });
    expect(c.seller).toBe(somsak.did);
    expect(c.registry.terms.statement.owner).toBe(somsak.did);
    expect(c.registry.terms.duty.amount).toBe(Math.floor(52_000_000 * 50 / 10_000));
    expect(c.total.amount).toBe(52_000_000 + c.registry.terms.duty.amount + c.registry.terms.fee.amount);
  });

  test('someone else\'s title document — no deal', async () => {
    const hits = (await me.searchEverywhere(all)).hits.filter(h => h.author === crook.did);
    expect(hits.length).toBe(1);
    await expect(quoteProperty(me, hits[0]!, { arbiters: w.arbiters })).rejects.toThrow('title document');
  });

  test('a bike pledged to a bank: the statement shows the encumbrance — no deal; the pledge is lifted — go ahead', async () => {
    const bank = generateKeyPair().did;
    w.transport.encumber('VIN-MLHJC9110N5100001', { kind: 'pledge', by: bank, note: 'car loan, Krungthai' });
    await expect(quoteProperty(me, await find('VIN-MLHJC9110N5100001'), { arbiters: w.arbiters })).rejects.toThrow('encumbrance: pledge');
    w.transport.lift('VIN-MLHJC9110N5100001', 'pledge', bank);
    expect((await quoteProperty(me, await find('VIN-MLHJC9110N5100001'), { arbiters: w.arbiters })).total.currency).toBe(CUR);
  });
});

describe('title transfer: a car', () => {
  test('handover at a meeting under an act, registration at once: the price to the seller, duty and fee to the registry, the document to the buyer', async () => {
    await quiet();
    const m0 = bal(me.party!), s0 = bal(somsak.node.party!), r0 = bal(w.transport.node.party!);
    const c = await quoteProperty(me, await find('VIN-MR0FZ29G301234567'), { arbiters: w.arbiters });
    const oldTitle = somsak.listings.get('VIN-MR0FZ29G301234567')!.title.document;
    const reg = when(me.party!, e => e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
    const id = await buyProperty(me, c, { chain: w.chain });
    await reg;
    // the old document is revoked in the network, the registry has the buyer as the owner
    expect(await documentRevocation(w.chain, oldTitle)).toBeTruthy();
    expect(w.transport.record('VIN-MR0FZ29G301234567')!.owner).toBe(me.did);
    const title = await collectTitle(me, id);
    expect(title.document.holder).toBe(me.did);
    // meeting: the wrong item — the device will not sign
    const wrong = { ...somsak.handoverAct(id, { items: ['2 keys'], photos: photos('x') }), property: 'VIN-OTHER' };
    await expect(signHandover(me, id, wrong, proximityPair()[1])).rejects.toThrow('act');
    const act = somsak.handoverAct(id, { items: ['2 keys', 'service book'], photos: photos('hilux'), mileage_km: 48_120 });
    const [door, phone] = proximityPair();
    const c1 = closed(me.party!, id);
    const [r] = await Promise.all([somsak.handOver(id, act, door), signHandover(me, id, act, phone)]);
    expect(r.ok).toBe(true);
    await c1;
    const rt = c.registry.terms;
    await balanceIs(me.party!, m0 - c.total.amount);
    await balanceIs(somsak.node.party!, s0 + c.terms.price.amount);
    await balanceIs(w.transport.node.party!, r0 + rt.fee.amount + rt.duty.amount);
    // sold: it cannot be sold a second time
    await expect(quoteProperty(me, await find('VIN-MR0FZ29G301234567').catch(() => ({ author: somsak.did, url: null } as unknown as Hit)), { arbiters: w.arbiters })).rejects.toThrow();
  });
});

describe('title transfer: a dispute about the handover', () => {
  test('the bike is registered, but what was brought is not as listed: the buyer did not sign the act, the arbiter lowered the price — the seller pays the arbitration', async () => {
    await quiet();
    const m0 = bal(me.party!), s0 = bal(motors.node.party!), a0 = bal(w.arbiter.a.node.party!);
    const c = await quoteProperty(me, await find('VIN-MH3SG4610P0200002'), { arbiters: w.arbiters });
    const reg = when(me.party!, e => e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
    const id = await buyProperty(me, c, { chain: w.chain });
    await reg;
    // the act shows scratches and a higher mileage than the listing: the buyer does not confirm the meeting but disputes before the handover deadline
    motors.handoverAct(id, { items: ['1 key'], photos: photos('nmax-scratched'), mileage_km: 9_800 });
    expect((await disputeSale(me, id, 'mileage 9,800 instead of 2,300, scratches on the fairing — see the photo in the act')).status).toBe('open');
    const cut = 1_500_000, rt = c.registry.terms;
    const done = closed(me.party!, id);
    expect((await w.arbiter.a.rule(id, { amounts: { price: c.terms.price.amount - cut, fee: rt.fee.amount, duty: rt.duty.amount }, forfeit: ['seller'],
      reason: 'the bike does not match the listing: mileage and fairing; the price is lowered for the repair and the mileage' })).ok).toBe(true);
    await done;
    await balanceIs(w.arbiter.a.node.party!, a0 + c.arbiter.fee.amount);
    await balanceIs(motors.node.party!, s0 + c.terms.price.amount - cut - c.arbiter.fee.amount);
    await balanceIs(me.party!, m0 - c.total.amount + cut);
    expect(w.transport.record('VIN-MH3SG4610P0200002')!.owner).toBe(me.did);
  });
});

describe('title transfer: preliminary agreement and earnest money (ADR 0079)', () => {
  /** A preliminary agreement: the earnest money is locked, the seller has put up the counter-earnest. */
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

  test('earnest money now, the balance by the deadline, then registration and handover — the seller gets the whole price, the earnest money counts towards it', async () => {
    await Promise.all([me.party!, kata.node.party!].map(p => p.idle()));    // the tail of settlements — before measuring
    const m0 = bal(me.party!), s0 = bal(kata.node.party!);
    const { c, id, E } = await preliminary('VIN-JTEBU3FJ605000001');
    await balanceIs(me.party!, m0 - E);
    const reg = when(me.party!, e => e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
    await payRest(me, id);
    await reg;
    const act = kata.handoverAct(id, { items: ['2 keys', 'service book'], photos: photos('fortuner'), mileage_km: 31_050 });
    const [door, phone] = proximityPair();
    const done = closed(me.party!, id);
    const [r] = await Promise.all([kata.handOver(id, act, door), signHandover(me, id, act, phone)]);
    expect(r.ok).toBe(true);
    await done;
    await balanceIs(me.party!, m0 - c.total.amount);
    await balanceIs(kata.node.party!, s0 + c.terms.price.amount);
    expect(w.transport.record('VIN-JTEBU3FJ605000001')!.owner).toBe(me.did);
  });

  test('the buyer did not pay the balance by the deadline — the earnest money goes to the seller, the counter-earnest came back', async () => {
    await Promise.all([me.party!, kata.node.party!].map(p => p.idle()));    // the tail of settlements — before measuring
    const m0 = bal(me.party!), s0 = bal(kata.node.party!);
    const { id, E } = await preliminary('VIN-MMBJJKL10NH000002');
    await closed(me.party!, id);
    await balanceIs(me.party!, m0 - E);
    await balanceIs(kata.node.party!, s0 + E);
  });

  test('the seller changed their mind before the balance was paid — the buyer gets the earnest money doubled', async () => {
    await Promise.all([me.party!, kata.node.party!].map(p => p.idle()));    // the tail of settlements — before measuring
    const m0 = bal(me.party!), s0 = bal(kata.node.party!);
    const { id, E } = await preliminary('VIN-MPATFS86JMT000003');
    const done = closed(me.party!, id);
    expect((await kata.withdraw(id, 'found a buyer who pays more')).ok).toBe(true);
    await done;
    await balanceIs(me.party!, m0 + E);
    await balanceIs(kata.node.party!, s0 - E);
    // after the withdrawal the buyer has nothing left to withdraw from
    await expect(withdrawSale(me, id, 'too late')).rejects.toThrow();
  });
});

describe('title transfer: an apartment (the registry checks by a human)', () => {
  test('an arrest after the deal, before registration: the registry refused — the buyer gets everything back', async () => {
    await Promise.all([me.party!, estate.node.party!].map(p => p.idle()));    // the tail of settlements — before measuring
    const m0 = bal(me.party!), s0 = bal(estate.node.party!);
    const { id } = await buyReady('CHANOTE-83-01');
    w.land.encumber('CHANOTE-83-01', { kind: 'arrest', by: generateKeyPair().did, note: 'court order in a case about the developer\'s debts' });
    const c = closed(me.party!, id);
    expect((await w.land.register(id)).ok).toBe(true);    // the fact refused
    await c;
    await balanceIs(me.party!, m0);
    await balanceIs(estate.node.party!, s0);
    expect(w.land.record('CHANOTE-83-01')!.owner).toBe(estate.did);
  });

  test('registered, keys handed over without an act, the buyer did not object by the handover deadline — the price goes to the seller', async () => {
    await quiet();                                                     // the tail of the previous test's settlements — before measuring
    const m0 = bal(me.party!), s0 = bal(estate.node.party!), r0 = bal(w.land.node.party!);
    const { c, id } = await buyReady('CHANOTE-83-02');
    const reg = when(me.party!, e => e.escrow === id && e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
    expect((await w.land.register(id)).ok).toBe(true);
    await reg;                                                         // the fact has reached the agent — the document can be collected
    expect((await collectTitle(me, id)).document.holder).toBe(me.did);
    await closed(me.party!, id);
    await balanceIs(me.party!, m0 - c.total.amount);
    await balanceIs(estate.node.party!, s0 + c.terms.price.amount);
    await balanceIs(w.land.node.party!, r0 + c.registry.terms.fee.amount + c.registry.terms.duty.amount);
  });

  test('the registry did not register by its deadline — everything comes back by itself', async () => {
    await quiet();
    const m0 = bal(me.party!), s0 = bal(estate.node.party!);
    const { id } = await buyReady('CHANOTE-83-03');
    await closed(me.party!, id);
    await balanceIs(me.party!, m0);
    await balanceIs(estate.node.party!, s0);
  });
});

describe('title transfer: an item pledged to a bank (ADR 0080)', () => {
  test('a bike on credit: the debt to the bank from the price, the rest to the seller; the pledge is lifted by the same registration', async () => {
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
    await balanceIs(bank.node.party!, b0 + 4_200_000);                // to the bank — on the registry's fact, without waiting for the handover
    const act = rawai.handoverAct(id, { items: ['key', 'service book'], photos: photos('adv') });
    const [door, phone] = proximityPair();
    const done = closed(me.party!, id);
    await Promise.all([rawai.handOver(id, act, door), signHandover(me, id, act, phone)]);
    await done;
    await balanceIs(me.party!, m0 - c.total.amount);
    await balanceIs(rawai.node.party!, s0 + 6_500_000 - 4_200_000);
  });

  test('a mortgaged apartment, an arrest before registration: the registry refuses, everything back, nothing to the bank, the pledge stays', async () => {
    const homes = await w.addSeller('Rawai Homes', { kind: 'company', registry: 'land', items: [
      { property: 'CHANOTE-83-77', kind: 'realty', description: 'Rawai townhouse, 96 m²', price: money(250_000_000), location: at(-6_000, 4_000), area_m2: 96 }] });
    w.pledge(bank, homes, 'CHANOTE-83-77', 180_000_000, 'mortgage');
    await Promise.all([me.party!, homes.node.party!, bank.node.party!, w.land.node.party!].map(p => p.idle()));
    const m0 = bal(me.party!), b0 = bal(bank.node.party!);
    const c = await quoteProperty(me, await find('CHANOTE-83-77'), { arbiters: w.arbiters });
    let ready!: (id: HashId) => void; const r = new Promise<HashId>(x => { ready = x; });
    const off = w.land.onReady(id => ready(id));
    const id = await buyProperty(me, c, { chain: w.chain });
    expect(await r).toBe(id);                                         // ready only after the bank's fact payoff_locked
    off();
    w.land.encumber('CHANOTE-83-77', { kind: 'arrest', by: generateKeyPair().did, note: 'court order for the seller\'s debt' });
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
/** Buy a car on credit from a new seller and wait for registration. */
async function buyOnCredit(name: string, vin: string, price: number, loan: number, lender = bank) {
  const s = await w.addSeller(name, { kind: 'company', registry: 'transport', items: [
    { property: vin, kind: 'vehicle', description: `${name}: car`, price: money(price), location: at(1_500, -500), year: 2019 }] });
  await Promise.all([me.party!, s.node.party!, lender.node.party!, w.transport.node.party!].map(p => p.idle()));
  const c = await quoteProperty(me, await find(vin), { arbiters: w.arbiters, credit: credit(loan, lender) });
  const reg = when(me.party!, e => e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
  const id = await buyProperty(me, c, { chain: w.chain });
  await reg;
  return { s, c, id };
}

describe('title transfer: buying on credit (ADR 0081)', () => {
  test('a car on credit: the bank pays 80% of the price, the buyer the rest; registration sets the bank\'s pledge', async () => {
    const chalong = await w.addSeller('Chalong Auto', { kind: 'company', registry: 'transport', items: [
      { property: 'VIN-MRHGM6650LP000010', kind: 'vehicle', description: 'Honda City 1.0 Turbo, blue', price: money(12_000_000), location: at(1_500, -500), make: 'Honda', model: 'City', year: 2020, mileage_km: 40_000 }] });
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
    const act = chalong.handoverAct(id, { items: ['2 keys'], photos: photos('city') });
    const [door, phone] = proximityPair();
    const done = closed(me.party!, id);
    await Promise.all([chalong.handOver(id, act, door), signHandover(me, id, act, phone)]);
    await done;
    await balanceIs(me.party!, m0 - (c.total.amount - 9_600_000));
    await balanceIs(bank.node.party!, b0 - 9_600_000);
    await balanceIs(chalong.node.party!, s0 + 12_000_000);
  });
});

describe('title transfer: repaying the credit on schedule (ADR 0082)', () => {
  test('the agent pays by itself at the moment of each installment; after the last one the bank lifts the pledge', async () => {
    // the grace period is longer than the shared bank's: we check that the agent pays by itself, not the speed of proofs under load
    const patient = await w.addLender('Kasikorn Bank', { credit: { ltv_bp: 8_000, installments: 3, rate_bp: 100, period_ms: 4_000, grace_ms: 60_000 }, funds: 100_000_000 });
    const { c, id } = await buyOnCredit('Patong Cars', 'VIN-MNTBB7A90L0000021', 10_000_000, 6_000_000, patient);
    const sched = c.credit!.terms.schedule;
    expect(sched.principal).toEqual([2_000_000, 2_000_000, 2_000_000]);
    expect(sched.amounts).toEqual([2_060_000, 2_040_000, 2_020_000]);   // 1% on the outstanding debt
    await Promise.all([me.party!, patient.node.party!].map(p => p.idle()));    // the tail of settlements — before measuring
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

  test('without autopay: an installment is overdue — the bank sees it at once; early — the outstanding debt without interest, the pledge is lifted', async () => {
    const { id } = await buyOnCredit('Karon Motors', 'VIN-MR2K29F30L0000022', 8_000_000, 6_000_000);
    const overdue = new Promise<number>(r => bank.onOverdue(o => { if (o.property === 'VIN-MR2K29F30L0000022') r(o.k); }));
    startCredit(me, id, { autopay: false });
    expect(await overdue).toBe(0);
    // the bank does not take them out of order
    await expect(payInstallment(me, id, 1)).rejects.toThrow('the payment due is payment 1');
    await payInstallment(me, id, 0);
    await Promise.all([me.party!].map(p => p.idle()));    // the tail of settlements — before measuring
    const m0 = bal(me.party!);
    const repaid = loanRepaid('VIN-MR2K29F30L0000022');
    await payInstallment(me, id, 'rest');
    await repaid;
    await balanceIs(me.party!, m0 - 4_000_000);
    expect(bank.loan('VIN-MR2K29F30L0000022')!.payoff.amount).toBe(0);
    expect(w.transport.record('VIN-MR2K29F30L0000022')!.encumbrances).toEqual([]);
  });
});

describe('title transfer: foreclosure (ADR 0083)', () => {
  test('overdue — court order — the bank sells: the debt to the bank, the rest to the former owner, the item to the new buyer', async () => {
    const VIN = 'VIN-MHFJW8EM0L0000023';
    const { id } = await buyOnCredit('Kathu Trucks', VIN, 9_000_000, 6_000_000);
    const overdue = new Promise<number>(r => bank.onOverdue(o => { if (o.property === VIN) r(o.k); }));
    startCredit(me, id, { autopay: false });
    expect(await overdue).toBe(0);
    const order = (issuer: ReturnType<typeof generateKeyPair>) => signWarrant(issuer, { to: w.transport.did, scope: { order: { action: 'foreclose', object: VIN, for: bank.did } }, reason: 'overdue credit, court ruling', ttlMs: 86_400_000 });
    // an order not from the court the registry answers to is not executed
    await expect(bank.foreclose(VIN, order(generateKeyPair()) as never, { price: 7_500_000 })).rejects.toThrow();
    await bank.foreclose(VIN, order(w.court) as never, { price: 7_500_000 });
    expect(w.transport.record(VIN)!.encumbrances.map(e => e.kind).sort()).toEqual(['foreclosure', 'pledge']);
    // the owner can no longer sell it themselves: the statement shows the foreclosure
    const ann = await w.addBuyer('Anna', 100_000_000);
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
    await balanceIs(me.party!, m0 + 1_500_000);                        // the rest of the price — to the former owner
    await balanceIs(ann.party!, a0 - c.total.amount);
  });
});

describe('title transfer: foreclosure auction (ADR 0084)', () => {
  test('sealed bids: the highest opened one wins; whoever does not open loses the bid deposit; the winner buys at their own price', async () => {
    const VIN = 'VIN-MPATFR86JLT000024';
    const { id } = await buyOnCredit('Rawai Trucks', VIN, 9_000_000, 6_000_000);
    const overdue = new Promise<number>(r => bank.onOverdue(o => { if (o.property === VIN) r(o.k); }));
    startCredit(me, id, { autopay: false });
    await overdue;
    // the participants — before the lot opens: a passport is not issued instantly, and bidding time is limited
    const [bob, carl, dave] = await Promise.all(['Bob', 'Carl', 'Dave'].map(n => w.addBuyer(n, 50_000_000)));
    const warrant = signWarrant(w.court, { to: w.transport.did, scope: { order: { action: 'foreclose', object: VIN, for: bank.did } }, reason: 'overdue credit', ttlMs: 86_400_000 });
    const lot = (await bank.foreclose(VIN, warrant as never, { auction: { deposit: 500_000, close_ms: 20_000, reveal_ms: 6_000, pay_ms: 60_000, min_price: 7_000_000 } }))!;
    await Promise.all([me, bob, carl, dave].map(a => a!.party!.idle()).concat([bank.node.party!.idle()]));
    const m0 = bal(me.party!), b0 = bal(bank.node.party!), [bob0, carl0, dave0] = [bob, carl, dave].map(a => bal(a!.party!));
    const outcomes = new Map<string, BidOutcome>();
    const settled = new Promise<void>(r => onBidOutcome(o => { outcomes.set(o.deal, o); if (outcomes.size === 2) r(); }));
    const result = new Promise<unknown>(r => bank.auction.onResult(r));
    const bid = async (a: Agent, amount: number, reveal = true) => placeBid(a, await quoteLot(a, { organizer: bank.did, url: w.lenderUrl(bank), lot }), { amount, chain: w.chain, arbiters: w.arbiters, reveal });
    await expect(bid(bob!, 6_500_000)).rejects.toThrow('at least');
    const [bobBid, carlBid] = [await bid(bob!, 8_500_000), await bid(carl!, 7_800_000)];
    await bid(dave!, 9_000_000, false);                                 // the highest, but not opened
    await result;
    await settled;
    expect(outcomes.get(bobBid)).toMatchObject({ ok: true, won: true, price: 8_500_000 });
    expect(outcomes.get(carlBid)).toMatchObject({ ok: true, won: false });
    // a loser cannot buy: only the winner gets a quote
    await expect(quoteForeclosure(carl!, { bank: bank.did, url: w.lenderUrl(bank), property: VIN, courts: [w.court.did] })).rejects.toThrow('another bidder won');
    const c = await quoteForeclosure(bob!, { bank: bank.did, url: w.lenderUrl(bank), property: VIN, courts: [w.court.did], credit: 500_000 });
    expect(c.terms.price.amount).toBe(8_500_000);
    expect(c.total.amount - c.registry.terms.fee.amount - c.registry.terms.duty.amount).toBe(8_000_000);   // the bid deposit is credited towards the debt
    const reg = when(bob!.party!, e => e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
    await buyForeclosure(bob!, c, { chain: w.chain });
    await reg;
    expect(w.transport.record(VIN)!.owner).toBe(bob!.did);
    await balanceIs(bob!.party!, bob0 - c.total.amount - 500_000);     // the bid deposit went to the bank as part of the price
    await balanceIs(carl!.party!, carl0);
    await balanceIs(dave!.party!, dave0 - 500_000);
    await balanceIs(bank.node.party!, b0 + 6_000_000 + 500_000);
    await balanceIs(me.party!, m0 + 2_500_000);
    for (const a of [bob, carl, dave]) stopBidTimers(a!);
  });
});

describe('title transfer: seller installments (ADR 0085)', () => {
  test('the down payment at once, the balance to the seller on schedule; the seller holds the pledge until the last installment', async () => {
    const VIN = 'VIN-MLHKF1130M5000025';
    const nai = await w.addSeller('Nai Harn Motors', { kind: 'company', registry: 'transport', installments: { down_bp: 3_000, installments: 3, rate_bp: 100, period_ms: 8_000, grace_ms: 8_000 }, items: [
      { property: VIN, kind: 'vehicle', description: 'Honda Click 160, white', price: money(3_000_000), location: at(800, 800), year: 2019 }] });
    await expect(quoteProperty(me, await find(VIN), { arbiters: w.arbiters, installments: 2_500_000 })).rejects.toThrow('down payment');
    await Promise.all([me.party!, nai.node.party!, w.transport.node.party!].map(p => p.idle()));
    const m0 = bal(me.party!), s0 = bal(nai.node.party!);
    const c = await quoteProperty(me, await find(VIN), { arbiters: w.arbiters, installments: 2_000_000 });
    const sched = c.terms.installments!.schedule, paidTotal = sched.amounts.reduce((a, b) => a + b, 0);
    const reg = when(me.party!, e => e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
    const id = await buyProperty(me, c, { chain: w.chain });
    await reg;
    expect(w.transport.record(VIN)!.encumbrances.map(e => [e.kind, e.by])).toEqual([['pledge', nai.did]]);
    // the schedule counts from registration: the agent starts paying at once
    const repaid = new Promise<void>(r => nai.desk.onRepaid(p => { if (p === VIN) r(); }));
    startCredit(me, id, { autopay: true });
    const act = nai.handoverAct(id, { items: ['key'], photos: photos('click') });
    const [door, phone] = proximityPair();
    await Promise.all([nai.handOver(id, act, door), signHandover(me, id, act, phone)]);
    await closed(me.party!, id);
    await repaid;
    expect(w.transport.record(VIN)!.encumbrances).toEqual([]);
    expect(nai.desk.loan(VIN)!.credit!.overdue).toEqual([]);
    await balanceIs(me.party!, m0 - (c.total.amount - 2_000_000) - paidTotal);
    await balanceIs(nai.node.party!, s0 + 1_000_000 + paidTotal);
  });

  test('overdue — the seller itself forecloses by court order and sells at auction: the debt to it, the rest to the owner', async () => {
    const VIN = 'VIN-MLHKF1130M5000026';
    const kata = await w.addSeller('Kata Scooters', { kind: 'company', registry: 'transport', installments: { down_bp: 3_000, installments: 3, rate_bp: 100, period_ms: 3_000, grace_ms: 2_000 }, items: [
      { property: VIN, kind: 'vehicle', description: 'Yamaha NMAX, grey', price: money(3_000_000), location: at(810, 800), year: 2021 }] });
    const c = await quoteProperty(me, await find(VIN), { arbiters: w.arbiters, installments: 2_000_000 });
    const reg = when(me.party!, e => e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
    const id = await buyProperty(me, c, { chain: w.chain });
    await reg;
    const overdue = new Promise<number>(r => kata.desk.onOverdue(o => { if (o.property === VIN) r(o.k); }));
    startCredit(me, id, { autopay: false });                           // the buyer does not pay
    const act = kata.handoverAct(id, { items: ['key'], photos: photos('nmax') });
    const [door, phone] = proximityPair();
    await Promise.all([kata.handOver(id, act, door), signHandover(me, id, act, phone)]);
    await closed(me.party!, id);
    await overdue;
    const warrant = signWarrant(w.court, { to: w.transport.did, scope: { order: { action: 'foreclose', object: VIN, for: kata.did } }, reason: 'overdue installments', ttlMs: 86_400_000 });
    const [eric, fred] = await Promise.all(['Eric', 'Fred'].map(n => w.addBuyer(n, 10_000_000)));   // before the lot opens
    const lot = (await kata.desk.foreclose(VIN, warrant as never, { auction: { deposit: 100_000, close_ms: 15_000, reveal_ms: 5_000, pay_ms: 60_000 } }))!;
    expect(w.transport.record(VIN)!.encumbrances.map(e => e.kind).sort()).toEqual(['foreclosure', 'pledge']);
    await Promise.all([me, eric, fred].map(a => a!.party!.idle()).concat([kata.node.party!.idle()]));
    const m0 = bal(me.party!), k0 = bal(kata.node.party!), [e0, f0] = [eric, fred].map(a => bal(a!.party!));
    const outcomes = new Map<string, BidOutcome>();
    const settled = new Promise<void>(r => onBidOutcome(o => { outcomes.set(o.deal, o); if (outcomes.size === 2) r(); }));
    const url = w.sellerUrl(kata);
    const bid = async (a: Agent, amount: number) => placeBid(a, await quoteLot(a, { organizer: kata.did, url, lot }), { amount, chain: w.chain, arbiters: w.arbiters });
    await expect(bid(eric!, 1_500_000)).rejects.toThrow('at least');  // not below the debt
    const ericBid = await bid(eric!, 2_600_000); await bid(fred!, 2_300_000);
    await settled;
    expect(outcomes.get(ericBid)).toMatchObject({ ok: true, won: true, price: 2_600_000 });
    const q = await quoteForeclosure(eric!, { bank: kata.did, url, property: VIN, courts: [w.court.did], credit: 100_000 });
    const reg2 = when(eric!.party!, e => e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'registered');
    // the registry is disconnected from the network while the buyer puts up the deposit: it learns the proven amount from the snapshot after connecting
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

describe('seller restart', () => {
  test('the buyer paid while the seller was disconnected from the network: after connecting — the guarantee, the application to the registry, registration', async () => {
    const PROP = 'VIN-MLHKF1130M5000031';
    const tuk = await w.addSeller('Tuk Garage', { kind: 'company', registry: 'transport', items: [
      { property: PROP, kind: 'vehicle', location: phuket, description: 'Honda Click 125, red', price: { amount: 5_500_000, currency: CUR }, make: 'Honda', model: 'Click 125', year: 2022, mileage_km: 9_000 }] });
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
