// End-to-end "city transport" scenarios (transit/v0, ADR 0114): one daily maximum across a metro and a bus company, blind one-time tokens — the city network
// knows how many rides, not whose; the bill is worked out by both sides; the operators share the money by the tokens collected.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { tokenKey, type Did, type HashId, type Token } from '../../accord-core/src/index.ts';
import type { Party } from '../../accord-chain/src/index.ts';
import { startWorld, CUR, type World } from '../src/world.ts';
import { TransitNetwork } from '../../accord-node/examples/transit/network-service.ts';
import { Gate } from '../../accord-node/examples/transit/gate.ts';
import { billOf } from '../../accord-node/examples/transit/profile.ts';
import { buyDay, ride, closeDay, spentToday, watchDays, type DayNotice } from '../../accord-agent/examples/transit/ride.ts';

const tariff = { currency: CUR, fare: 3_000, day_max: 10_000, rides: 8 }, seed = crypto.getRandomValues(new Uint8Array(32));
let w: World, city: TransitNetwork, url: string, metro: Gate, bus: Gate, off: () => void;
const notices: DayNotice[] = [], waiting = new Set<() => void>(), disputes: string[] = [];
const notice = (id: string) => new Promise<DayNotice>(r => { const f = () => { const n = notices.find(x => x.id === id); if (n) { waiting.delete(f); r(n); } }; waiting.add(f); f(); });
const bal = (p: Party) => p.wallet.balance(CUR), waitBal = (p: Party, v: number) => p.wallet.waitUntil(() => bal(p) === v).then(() => expect(bal(p)).toBe(v));
const me = () => w.agent.party!, at = (g: Gate) => (day: string, t: Token) => g.open(day, t);

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/transit/', import.meta.url).pathname, buyerFunds: 500_000 });
  const m = await w.org('metro', { legal_name: 'Metro' }, () => ({ behavior: {} })), b = await w.org('bus', { legal_name: 'Bus Company' }, () => ({ behavior: {} }));
  const o = await w.org('city', { legal_name: 'City Transport' }, n => {
    city = new TransitNetwork(n, { chains: [w.chain.did], arbiters: w.shopArbiterPolicy.arbiters, tariff, seed, timing: { return_ms: 5_000, bill_ms: 20_000, claim_ms: 4_000 },
      operators: [m, b].map(x => ({ did: x.node.did as Did, pay_to: x.node.payTo() })) });
    return { behavior: city.behavior(), extra: city.handlers() };
  });
  url = o.url;
  await w.mint(city.node.payTo(), 500_000); await city.node.party!.wallet.waitBalance(CUR, 500_000);
  metro = new Gate(m.node, { did: city.did as Did, url }); bus = new Gate(b.node, { did: city.did as Did, url });
  await w.agent.connectChain({ url: w.chain.url, chain: w.chain.chain });
  off = watchDays(w.agent, n => { notices.push(n); for (const f of [...waiting]) f(); }, { dispute: async (_, r) => { disputes.push(r); } });
}, 240_000);
afterAll(() => { off?.(); city?.stop(); w?.stop(); });

const buy = (day: string) => buyDay(w.agent, { did: city.did as Did, url }, { day, max: 12_000, chain: w.chain, arbiters: w.buyerArbiters });
const left = (day: string) => city.openDay(day, new Date(Date.now() + 25_000));

test('the bill: rides at the fare, no more than the daily maximum', () => {
  expect([0, 1, 3, 4, 8].map(n => billOf(tariff, n))).toEqual([0, 3_000, 9_000, 10_000, 10_000]);
});

describe('city transport', () => {
  test('five rides on two operators cost the daily maximum; a token works once; the money is shared by the tokens', async () => {
    const m0 = bal(me()), c0 = bal(city.node.party!), x0 = bal(metro.node.party!), b0 = bal(bus.node.party!);
    await left('d1');
    const id = await buy('d1');
    const shown: Token[] = [];
    for (const g of [metro, bus, metro, metro, bus]) expect((await ride(w.agent, id, (d, t) => { shown.push(t); return g.open(d, t); })).open).toBe(true);
    expect(spentToday(w.agent, id)).toBe(10_000);
    expect(await bus.open('d1', shown[0]!)).toMatchObject({ open: false, reason: 'conflict: the token is already used' });
    expect((await bus.open('d1', { t: shown[0]!.t, w: shown[1]!.w })).reason).toContain('not our token');
    // the rides the city network has kept hold nothing of the person or the deal
    const kept = JSON.stringify((city as unknown as { usedOf(d: string): unknown }).usedOf('d1'));
    expect(kept.includes(w.agent.did) || kept.includes(id)).toBe(false);
    const asked = city.pass(id)!; for (const t of shown) expect(JSON.stringify(asked).includes(t.t) || JSON.stringify(asked).includes(t.w)).toBe(false);
    // the day ends — the tokens go back and the bill is paid without the person
    expect((await notice(id)).kind).toBe('paid');
    await Promise.all([waitBal(me(), m0 - 10_000), waitBal(city.node.party!, c0 + 10_000)]);
    const s = await city.settle('d1');
    expect(s).toEqual({ total: 10_000, shares: [{ did: metro.node.did, rides: 3, amount: 6_000 }, { did: bus.node.did, rides: 2, amount: 4_000 }] });
    expect(metro.rides.d1).toBe(3);
    await Promise.all([waitBal(metro.node.party!, x0 + 6_000), waitBal(bus.node.party!, b0 + 4_000)]);
    expect((await metro.open('d1', shown[0]!)).reason).toContain('over');
  });

  test('one ride — one fare; the gate did not open — nothing is paid for it', async () => {
    const m0 = bal(me());
    await left('d2');
    const id = await buy('d2');
    expect((await ride(w.agent, id, at(bus))).open).toBe(true);
    expect((await ride(w.agent, id, async () => ({ open: false, reason: 'the gate is broken' }))).open).toBe(false);
    expect(await closeDay(w.agent, id)).toMatchObject({ used: 1, fee: 3_000 });        // went home early
    expect((await notice(id)).kind).toBe('paid');
    await waitBal(me(), m0 - 3_000);
  });

  test('a separate key for one passenger and an inflated bill are noticed', async () => {
    const d = await left('d3'), days = (city as unknown as { days: Record<string, typeof d> }).days;
    days.d3 = { ...d, key: tokenKey(seed, 'marked').public };
    await expect(buy('d3')).rejects.toThrow('published for everybody');
    days.d3 = d;
    const id: HashId = await buy('d3');
    expect((await ride(w.agent, id, at(metro))).open).toBe(true);
    const own = city as unknown as { count(i: string, b: Token[]): { used: number; fee: number; spent: unknown[] } }, honest = own.count.bind(city);
    own.count = (i, b) => { const c = { ...honest(i, b), used: 3, fee: 9_000 }; const p = city.pass(i)!; Object.assign(p, { closing: c }); return c; };
    await closeDay(w.agent, id);
    expect((await notice(id)).kind).toBe('overcharge');
    expect(disputes).toEqual(['the bill is 9000, by the tokens it is 3000']);
  });
});
