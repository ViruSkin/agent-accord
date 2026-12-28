// End-to-end scenarios of the "hotels" sphere (ADR 0077, profile stay/v0): search for rooms nearby, the right to host guests
// (a license or a title document), the full price, cancellation rules executed by the network, check-in and check-out by a meeting
// under an act (ADR 0076), a digital key and a lock, a damage dispute after check-out, "no rooms" — the host's deposit goes to the guest, no-show.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(180_000);
import { proximityPair, type HashId } from '../../accord-core/src/index.ts';
import type { Party, DealEvent } from '../../accord-chain/src/index.ts';
import type { Agent, Hit, QueryTemplate } from '../../accord-agent/src/index.ts';
import type { Host, RoomType } from '../../accord-node/examples/stay/host-service.ts';
import { stayLines } from '../../accord-node/examples/stay/profile.ts';
import { quoteStay, bookStay, cancelStay, signCheckin, signCheckout, keyOf, presentKey, disputeStay } from '../../accord-agent/examples/stay/stay.ts';
import { startStayWorld, CUR, type StayWorld } from '../src/stay-world.ts';

const timing = { night_ms: 6_000, checkin_window_ms: 6_000, claim_ms: 3_000, grace_ms: 3_000,
  // everything back up to 30 s before check-in, half up to 15 s
  cancel: [{ before_ms: 30_000, refund_bp: 10_000 }, { before_ms: 15_000, refund_bp: 5_000 }] };
const patong = { lat_e6: 7_896_000, lon_e6: 98_296_000 };
const NIGHT = 250_000;
let w: StayWorld, me: Agent, bay: Host, malee: Host, fake: Host, inn: Host;
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });
const closed = (p: Party, id: string) => p.deal(id)?.closed ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'closed');
const bal = (p: Party) => p.wallet.balance(CUR);
async function balanceIs(p: Party, v: number, ms = 120_000) { await Promise.race([p.wallet.waitUntil(() => bal(p) === v), new Promise(r => setTimeout(r, ms))]); expect(bal(p)).toBe(v); }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const photos = (tag: string) => [1, 2].map(i => `sha256:${(tag + i).padEnd(64, '0').slice(0, 64).replace(/[^0-9a-f]/g, 'a')}`);
const room = (code: string, property: string, title: string, o: Partial<RoomType> = {}): RoomType =>
  ({ code, property, title, capacity: 2, beds: 1, area_m2: 32, night: { amount: NIGHT, currency: CUR }, count: 5, location: patong, ...o });
const rooms2: QueryTemplate = { schema: 'stay', type: 'stay.room', filters: [{ path: 'capacity', op: 'range', min: 2 }], near: { ...patong, radius_m: 5_000 } };

async function find(code: string): Promise<Hit> {
  const { hits } = await me.searchEverywhere(rooms2);
  const h = hits.find(x => (x.record.body as { code: string }).code === code);
  if (!h) throw new Error(`room ${code} not found`);
  return h;
}
const quiet = () => Promise.all([me.party!, bay.node.party!, malee.node.party!, inn.node.party!, w.arbiter.a.node.party!].map(p => p.idle()));
/** Booking: check-in in inMs; we wait until the host makes their deposit. */
async function book(h: Host, code: string, inMs: number, nights = 1) {
  await quiet();
  const q = await quoteStay(me, await find(code), { checkin: new Date(Date.now() + inMs).toISOString(), nights, guests: 2, arbiters: w.arbiters });
  const dep = when(h.node.party!, e => e.kind === 'deposit' && e.change.role === 'host');
  const t0 = Date.now();
  const id = await bookStay(me, q, { chain: w.chain });
  await dep;
  await Promise.all([me.party!.idle(), h.node.party!.idle()]);
  return { q, id, t0 };
}
async function meet(host: (l: ReturnType<typeof proximityPair>[0]) => Promise<{ ok: boolean }>, guest: (l: ReturnType<typeof proximityPair>[1]) => Promise<unknown>) {
  const [door, phone] = proximityPair();
  const [r, t] = await Promise.all([host(door), guest(phone)]);
  expect(t).not.toBeNull();
  return r;
}

beforeAll(async () => {
  w = await startStayWorld({ dir: new URL('../.test-data/stay/', import.meta.url).pathname, timing });
  bay = await w.addHost('Patong Bay Hotel', { right: 'license', taxes: [{ name: 'VAT', bp: 700 }, { name: 'Service charge', bp: 1_000 }],
    props: [{ property: 'PBH', name: 'Patong Bay Hotel', kind: 'hotel', location: patong, amenities: ['pool', 'wifi'] }],
    rooms: [room('PBH-DLX', 'PBH', 'Deluxe Sea View'), room('PBH-STD', 'PBH', 'Standard', { night: { amount: 180_000, currency: CUR } })] });
  malee = await w.addHost('Khun Mali', { right: 'title', props: [{ property: 'MALEE-HOUSE', name: 'Malee Guesthouse', kind: 'guesthouse', location: patong }],
    rooms: [room('MALEE-R1', 'MALEE-HOUSE', 'Double room with garden view', { count: 1, night: { amount: 120_000, currency: CUR } })] });
  fake = await w.addHost('Sunset Villa', { right: 'none', props: [{ property: 'SUNSET', name: 'Sunset Villa', kind: 'apartment', location: patong }],
    rooms: [room('SUNSET-V', 'SUNSET', 'Villa with pool', { night: { amount: 90_000, currency: CUR } })] });
  inn = await w.addHost('Overbooked Inn', { right: 'license', overbook: true, props: [{ property: 'INN', name: 'Overbooked Inn', kind: 'hotel', location: patong }],
    rooms: [room('INN-STD', 'INN', 'Standard', { count: 1, night: { amount: 100_000, currency: CUR } })] });
  me = await w.addGuest('Anna', 20_000_000);
}, 300_000);
afterAll(() => w?.stop());

describe('hotels: search, right, price', () => {
  test('rooms for two near Patong are found; without a license and without a title document we do not book', async () => {
    const codes = (await me.searchEverywhere(rooms2)).hits.map(h => (h.record.body as { code: string }).code).sort();
    expect(codes).toEqual(['INN-STD', 'MALEE-R1', 'PBH-DLX', 'PBH-STD', 'SUNSET-V']);
    await expect(quoteStay(me, await find('SUNSET-V'), { checkin: new Date(Date.now() + 60_000).toISOString(), nights: 1, guests: 2, arbiters: w.arbiters })).rejects.toThrow('right to accept guests');
    const m = await quoteStay(me, await find('MALEE-R1'), { checkin: new Date(Date.now() + 60_000).toISOString(), nights: 1, guests: 2, arbiters: w.arbiters });
    expect(m.right).toBe('title');
  });

  test('the price is full: nights, VAT and service charge as lines, the total is their sum; the cancellation rules are lines of the plan', async () => {
    const q = await quoteStay(me, await find('PBH-DLX'), { checkin: new Date(Date.now() + 60_000).toISOString(), nights: 2, guests: 2, arbiters: w.arbiters });
    expect(q.right).toBe('license');
    expect(q.price.taxes.map(t => t.name)).toEqual(['VAT', 'Service charge']);
    expect(q.price.total.amount).toBe(2 * NIGHT + Math.floor(2 * NIGHT * 0.07) + Math.floor(2 * NIGHT * 0.1));
    // everything back before the first step — there is no line without a refund; two lines for the steps
    expect(stayLines(q.price.total.amount, q.terms.cancel).map(l => l.tier)).toEqual([0, 1]);
    await expect(quoteStay(me, await find('PBH-DLX'), { checkin: new Date(Date.now() + 60_000).toISOString(), nights: 1, guests: 3, arbiters: w.arbiters })).rejects.toThrow('up to 2 guests');
  });
});

describe('hotels: cancellation by the rules, executed by the network', () => {
  test('early cancellation — everything back, the deposits of both sides return', async () => {
    const m0 = bal(me.party!), h0 = bal(bay.node.party!);
    const { id } = await book(bay, 'PBH-DLX', 60_000);
    const c = closed(me.party!, id);
    await cancelStay(me, id);
    await c;
    await balanceIs(me.party!, m0);
    await balanceIs(bay.node.party!, h0);
  });

  test('cancellation after the first step\'s deadline — half to the host; the rules cannot be changed later', async () => {
    const m0 = bal(me.party!), h0 = bal(bay.node.party!);
    const { q, id } = await book(bay, 'PBH-STD', 40_000);
    // the plan's deadlines count from the payment lock (network time): the first step has passed, the second has not yet
    const funded = me.party!.deal(id)!.funded_at!;
    await sleep(Math.max(0, funded + q.terms.cancel[0]!.until_ms + 2_000 - Date.now()));
    expect(Date.now()).toBeLessThan(funded + q.terms.cancel[1]!.until_ms);
    const c = closed(me.party!, id);
    await cancelStay(me, id);
    await c;
    const total = q.price.total.amount, kept = total - Math.floor(total * 5_000 / 10_000);
    await balanceIs(me.party!, m0 - kept);
    await balanceIs(bay.node.party!, h0 + kept);
  });
});

describe('hotels: check-in, key, check-out', () => {
  test('check-in is a meeting under an act for the room type in the booking; the key opens its own room; check-out — the key is revoked, the deposit is back', async () => {
    const m0 = bal(me.party!), h0 = bal(malee.node.party!);
    const { q, id } = await book(malee, 'MALEE-R1', 5_000, 3);
    // the host offers another room — the guest's device does not confirm
    const wrong = malee.checkinAct(id, { room: '2', photos: photos('wrong'), room_type: 'Single room, no window' });
    await expect(signCheckin(me, id, wrong, proximityPair()[1])).rejects.toThrow('booked');
    const act = malee.checkinAct(id, { room: '1', photos: photos('in') });
    expect((await meet(l => malee.checkIn(id, act, l), l => signCheckin(me, id, act, l))).ok).toBe(true);
    const key = (await keyOf(me, id))!;
    expect(key).not.toBeNull();
    expect(malee.door('1', presentKey(key), me.did)).toEqual({ open: true });
    expect(malee.door('2', presentKey(key), me.did).open).toBe(false);
    // after the claim period the payment goes to the host (her deposit came back at check-in)
    await when(malee.node.party!, e => e.escrow === id && e.kind === 'released');
    const out = malee.checkoutAct(id, { photos: photos('out') });
    const c = closed(me.party!, id);
    expect((await meet(l => malee.checkOut(id, out, l), l => signCheckout(me, id, out, l))).ok).toBe(true);
    expect(malee.door('1', presentKey(key), me.did)).toEqual({ open: false, reason: 'the key is revoked' });
    await c;
    await balanceIs(me.party!, m0 - q.price.total.amount);
    await balanceIs(malee.node.party!, h0 + q.price.total.amount);
  });
});

describe('hotels: damage dispute', () => {
  test('after check-out the host claimed damage, the guest disagrees: the arbiter awarded a part — from the guest\'s deposit, the guest pays the arbiter\'s fee', async () => {
    await quiet();
    const m0 = bal(me.party!), h0 = bal(bay.node.party!), a0 = bal(w.arbiter.a.node.party!);
    const { q, id } = await book(bay, 'PBH-DLX', 5_000, 1);
    const act = bay.checkinAct(id, { room: '512', photos: photos('in512') });
    expect((await meet(l => bay.checkIn(id, act, l), l => signCheckin(me, id, act, l))).ok).toBe(true);
    await when(bay.node.party!, e => e.escrow === id && e.kind === 'released');   // the payment for the night went to the host
    const out = bay.checkoutAct(id, { photos: photos('out512') });
    expect((await meet(l => bay.checkOut(id, out, l), l => signCheckout(me, id, out, l))).ok).toBe(true);
    // within the claim period: without a dispute the guest's deposit would come back by itself
    expect((await bay.dispute(id, 'broken floor lamp, stain on the carpet: 200 000')).ok).toBe(true);
    expect((await disputeStay(me, id, 'the lamp was wobbly at check-in, I admit the stain')).status).toBe('open');
    const c = closed(me.party!, id);
    const damage = 80_000;
    expect((await w.arbiter.a.rule(id, { amounts: { stay_0: q.price.total.amount, bond: 0, overstay: 0, damage }, forfeit: ['guest'],
      reason: 'the lamp is already damaged in the check-in photos; the stain, by the check-out photos — carpet cleaning' })).ok).toBe(true);
    await c;
    await balanceIs(w.arbiter.a.node.party!, a0 + q.arbiter.fee.amount);
    await balanceIs(bay.node.party!, h0 + q.price.total.amount + damage);
    await balanceIs(me.party!, m0 - q.price.total.amount - damage - q.arbiter.fee.amount);
  });
});

describe('hotels: no rooms and no-show', () => {
  test('more sold than there are rooms: admitted "no rooms" — the guest gets everything back plus the host\'s deposit', async () => {
    const m0 = bal(me.party!), h0 = bal(inn.node.party!);
    const a = await book(inn, 'INN-STD', 60_000);
    const b = await book(inn, 'INN-STD', 60_000);
    const c = closed(me.party!, b.id);
    expect((await inn.walk(b.id, 'one room, but two bookings')).ok).toBe(true);
    await c;
    const bond = b.q.price.bond.amount;
    await cancelStay(me, a.id);
    await closed(me.party!, a.id);
    await balanceIs(me.party!, m0 + bond);
    await balanceIs(inn.node.party!, h0 - bond);
  });

  test('no-show: by the end of the check-in day neither a check-in nor a cancellation — the payment goes to the host, the deposits come back', async () => {
    const m0 = bal(me.party!), h0 = bal(bay.node.party!);
    const { q, id } = await book(bay, 'PBH-STD', 3_000);
    await closed(me.party!, id);
    await balanceIs(me.party!, m0 - q.price.total.amount);
    await balanceIs(bay.node.party!, h0 + q.price.total.amount);
  });
});
