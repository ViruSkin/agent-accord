// Booking a master (ADR 0125, profile appointment/v0): free times, several services in one visit, a lower final price, a move to another
// time without losing money, a replaced master, a late cancellation, the salon's fault, a dispute.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(180_000);
import { proximityPair, type HashId } from '../../accord-core/src/index.ts';
import { shutdownZk, type Party } from '../../accord-chain/src/index.ts';
import type { Agent } from '../../accord-agent/src/index.ts';
import { freeSlots, quoteBooking, book, cancelBooking, onMasterReplaced, arrive, confirm, disputeBooking } from '../../accord-agent/examples/appointment/booking.ts';
import { PAYOUT } from '../../accord-node/examples/appointment/profile.ts';
import type { Salon } from '../../accord-node/examples/appointment/salon-service.ts';
import { startStocksWorld, CUR, type StocksWorld } from '../src/stocks-world.ts';

const FUNDS = 1_000_000, H = 3_600_000;
let w: StocksWorld, s: { salon: Salon; url: string }, ann: Agent, bob: Agent, day: number;
const bal = (p: Party) => p.wallet.balance(CUR);
async function balanceIs(p: Party, v: number) { await Promise.race([p.wallet.waitUntil(() => bal(p) === v), Bun.sleep(60_000)]); expect(bal(p)).toBe(v); }
const party = () => s.salon.node.party!;
const place = () => ({ did: s.salon.did, url: s.url });
/** The salon has put up its penalty. */
const secured = (id: HashId) => new Promise<void>(r => { let off = () => {}; const look = () => { if (party().deal(id)?.lines.some(l => l?.payout === PAYOUT.penalty)) { off(); r(); } }; off = party().on(look); look(); });
const closed = (a: Agent, id: HashId) => new Promise<void>(r => { let off = () => {}; const look = () => { if (a.party!.deal(id)?.closed) { off(); r(); } }; off = a.onDeals(look); look(); });
async function make(a: Agent, at: number, x: { services?: string[]; master?: string; instead_of?: HashId } = {}) {
  const v = await quoteBooking(a, place(), { services: x.services ?? ['cut'], at: new Date(at).toISOString(), arbiters: w.arbiters, ...x });
  const id = await book(a, v, { chain: w.chain });
  await secured(id); await party().idle(); await a.party!.idle();
  return id;
}
const meet = async (a: Agent, id: HashId) => { const [desk, phone] = proximityPair(); const [r] = await Promise.all([s.salon.checkIn(id, desk), arrive(a, id, phone)]); expect(r.ok).toBe(true); };

beforeAll(async () => {
  w = await startStocksWorld({ dir: new URL('../.test-data/appointment/', import.meta.url).pathname, assets: [] });
  day = Math.ceil(Date.now() / H) * H + H;
  s = await w.addSalon('Mango Salon', { services: [
    { code: 'cut', title: 'Haircut', price: 50_000, duration_ms: H, masters: ['Noi', 'Som'] }, { code: 'color', title: 'Coloring', price: 150_000, duration_ms: 2 * H, masters: ['Noi'] }],
    shifts: { Noi: [{ from: day, to: day + 8 * H }], Som: [{ from: day, to: day + 4 * H }] },
    no_show_pct: 20, penalty: 10_000, free_cancel_before_ms: H, late_grace_ms: 15 * 60_000, confirm_ms: 4_000, step_ms: H });
  [ann, bob] = await Promise.all([w.addInvestor('ann', { money: FUNDS }), w.addInvestor('bob', { money: FUNDS })]);
}, 240_000);
afterAll(async () => { w?.stop(); await shutdownZk(); });

describe('booking a master', () => {
  test('free times for two services at once; the taken time disappears; the final price is lower than agreed', async () => {
    const ask = { services: ['cut', 'color'], from: new Date(day), to: new Date(day + 8 * H) }, slots = await freeSlots(ann, place(), ask);
    expect(slots.length).toBe(6);                                            // three hours in Noi's shift of eight; Som does not do coloring
    const s0 = bal(party()), id = await make(ann, day, { services: ['cut', 'color'] });
    expect((await freeSlots(bob, place(), ask))[0]!.at).toBe(new Date(day + 3 * H).toISOString());
    await expect(make(bob, day, { master: 'Noi' })).rejects.toThrow('taken');
    await meet(ann, id);
    await expect(s.salon.served(id, 250_000)).rejects.toThrow('above');
    expect((await s.salon.served(id, 180_000)).ok).toBe(true);
    expect((await confirm(ann, id)).ok).toBe(true);
    await closed(ann, id);
    await balanceIs(ann.party!, FUNDS - 180_000);
    await balanceIs(party(), s0 + 180_000);
  });

  test('a move to another time: both release the old booking, the money for it comes back, its time is free; someone else\'s booking cannot be moved', async () => {
    const b0 = bal(bob.party!), id = await make(bob, day + 4 * H, { master: 'Noi' });
    await expect(make(ann, day + 6 * H, { instead_of: id })).rejects.toThrow('not your booking');
    const moved = await make(bob, day + 6 * H, { instead_of: id });
    await closed(bob, id);
    await balanceIs(bob.party!, b0 - 60_000);
    expect(s.salon.slots(['cut'], { from: day + 4 * H, to: day + 4 * H, master: 'Noi' }).length).toBe(1);
    expect((await cancelBooking(bob, moved)).ok).toBe(true);                 // in time — free
    await balanceIs(bob.party!, b0);
  });

  test('the master is replaced after the free cancellation deadline — the client learns at once and refuses for free; the salon cancels — the penalty goes to the client', async () => {
    const b0 = bal(bob.party!);
    s.salon.opts.free_cancel_before_ms = 24 * H;                             // it is already too late to cancel for free
    const id = await make(bob, day + H, { master: 'Som' });
    const told = new Promise<string>(r => { const off = onMasterReplaced(bob, (d, m) => { if (d === id) { off(); r(m); } }); });
    await expect(s.salon.replaceMaster(id, 'Pim')).rejects.toThrow('not free');       // she does not work that day yet
    s.salon.opts.shifts.Pim = [{ from: day, to: day + 8 * H }];
    expect((await s.salon.replaceMaster(id, 'Pim')).ok).toBe(true);
    expect(await told).toBe('Pim');
    expect((await cancelBooking(bob, id)).ok).toBe(true);
    await closed(bob, id);
    await balanceIs(bob.party!, b0);
    const next = await make(bob, day + 2 * H, { master: 'Som' });
    expect((await s.salon.cancel(next, 'the master is ill')).ok).toBe(true);
    await closed(bob, next);
    await balanceIs(bob.party!, b0 + 10_000);
  });

  test('did not come — the no-show fee stays with the salon; a dispute about the work — the arbiter lowers the price, the salon pays the fee', async () => {
    s.salon.opts.late_grace_ms = 1_000;
    s.salon.opts.shifts.Som!.push({ from: Date.now(), to: day });
    const b0 = bal(bob.party!), id = await make(bob, Date.now() + 20_000, { master: 'Som' });
    await closed(bob, id);
    await balanceIs(bob.party!, b0 - 10_000);
    const a0 = bal(ann.party!), visit = await make(ann, day + 3 * H, { master: 'Som' });
    await meet(ann, visit);
    expect((await s.salon.served(visit)).ok).toBe(true);
    await disputeBooking(ann, visit, 'half of the work was not done, photos attached');
    expect((await w.arbiter.a.rule(visit, { amounts: { price: 20_000, no_show: 0, penalty: 0 }, forfeit: ['salon'], reason: 'the photos show unfinished work' })).ok).toBe(true);
    await closed(ann, visit);
    await balanceIs(ann.party!, a0 - 20_000);
  });
});
