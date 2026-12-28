// End-to-end "parking" scenarios (parking/v0, ADR 0109): a deal holds the space, entry and exit are meetings at the gate, both sides
// calculate the bill by the tariff; the driver's device does not confirm someone else's mark, an inflated bill or a substituted amount.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { proximityPair, type Did, type HashId } from '../../accord-core/src/index.ts';
import { commitAmount, type Party } from '../../accord-chain/src/index.ts';
import { startWorld, CUR, type World } from '../src/world.ts';
import { Parking } from '../../accord-node/examples/parking/parking-service.ts';
import { feeOf, markHash, markId, type Tariff, type Mark } from '../../accord-node/examples/parking/profile.ts';
import { quoteParking, bookParking, atGate, watchParking, type ParkingNotice } from '../../accord-agent/examples/parking/park.ts';

const LOT = 'Patong Central P2';
const tariff: Tariff = { currency: CUR, free_ms: 500, step_ms: 1_000, per_step: 2_000, day_ms: 86_400_000, day_max: 100_000 };
const timing = { hold_ms: 12_000, max_ms: 25_000, claim_ms: 5_000 };
const CAP = 25 * 2_000;
let w: World, lot: Parking, url: string, off: () => void;
const notices: ParkingNotice[] = [], waiting = new Set<() => void>();
const bal = (p: Party) => p.wallet.balance(CUR);
const waitBal = (p: Party, v: number) => p.wallet.waitUntil(() => bal(p) === v).then(() => expect(bal(p)).toBe(v));
const until = (p: Party, ok: () => boolean) => new Promise<void>(r => { if (ok()) return r(); const o = p.on(() => { if (ok()) { o(); r(); } }); });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/parking/', import.meta.url).pathname, buyerFunds: 2_000_000 });
  const o = await w.org('parking', { legal_name: 'Patong Parking Co' }, n => {
    lot = new Parking(n, { chains: [w.chain.did], arbiters: w.shopArbiterPolicy.arbiters, lot: LOT, places: 1, tariff, timing });
    return { behavior: lot.behavior(), extra: lot.handlers() };
  });
  url = o.url;
  w.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);
  await w.mint(lot.node.payTo(), 500_000); await lot.node.party!.wallet.waitBalance(CUR, 500_000);
  off = watchParking(w.agent, n => { notices.push(n); for (const f of [...waiting]) f(); }, { warn_ms: 15_000 });
}, 240_000);
afterAll(() => { off?.(); w?.stop(); });

const me = () => w.agent.party!, them = () => lot.node.party!;
const quote = (max = CAP) => quoteParking(w.agent, { did: lot.did as Did, url }, { lot: LOT, stay_ms: 10_000, max, arbiters: w.buyerArbiters });
async function book() {
  await Promise.all([me().idle(), them().idle()]);
  const a0 = bal(me()), p0 = bal(them());
  const q = await quote(), id = await bookParking(w.agent, q, { chain: w.chain });
  await until(them(), () => lot.stay(id)?.paid === true);
  return { id, q, a0, p0 };
}
async function gate(id: HashId, kind: Mark['kind']) {
  const [door, phone] = proximityPair();
  const [r] = await Promise.all([lot.gate(id, kind, door), atGate(w.agent, id, kind, phone)]);
  expect(r.ok).toBe(true);
}

test('tariff: free minutes, started step, daily cap', () => {
  const t: Tariff = { currency: CUR, free_ms: 15, step_ms: 60, per_step: 40, day_ms: 1_440, day_max: 300 };
  expect([15, 16, 60, 61, 700, 1_440, 1_441, 3_000].map(m => feeOf(t, m))).toEqual([0, 40, 40, 80, 300, 300, 340, 680]);
});

describe('parking', () => {
  test('entered and left: paid exactly by the tariff, the excess came back at once; the space was taken and freed', async () => {
    await expect(quote(10_000)).rejects.toThrow('more than');
    const { id, a0, p0 } = await book();
    await expect(quote()).rejects.toThrow('no spaces');
    await gate(id, 'entry');
    lot.tariff = { ...tariff, per_step: 9_000 };                        // the new tariff is not for those already parked
    await sleep(2_200);
    await gate(id, 'exit');
    lot.tariff = tariff;
    const fee = lot.stay(id)!.exit!.fee!;
    expect(fee).toBeGreaterThanOrEqual(3 * 2_000); expect(fee % 2_000).toBe(0); expect(fee).toBeLessThan(CAP);
    await Promise.all([waitBal(me(), a0 - fee), waitBal(them(), p0 + fee)]);
    expect(lot.free).toBe(1);
  });

  test('did not arrive by the deadline — everything back, the space is free', async () => {
    const { id, a0, p0 } = await book();
    await until(them(), () => !!them().deal(id)?.closed);
    await Promise.all([waitBal(me(), a0), waitBal(them(), p0)]);
    expect(lot.free).toBe(1);
  });

  test('the phone does not confirm an inflated bill or a substituted amount; it confirms an honest one', async () => {
    const { id, a0, p0 } = await book();
    await gate(id, 'entry');
    const honest = lot.mark.bind(lot);
    const cheat = async (f: (m: Mark) => Mark, why: string) => {
      lot.mark = (i, k, at) => { const m = f(honest(i, k, at)); (lot as unknown as { save(id: string, s: unknown): void }).save(i, { ...lot.stay(i)!, pending: m }); return m; };
      const [door, phone] = proximityPair();
      const [g, d] = await Promise.allSettled([lot.gate(id, 'exit', door), atGate(w.agent, id, 'exit', phone)]);
      lot.mark = honest;
      expect(g.status).toBe('rejected');
      expect(String((d as PromiseRejectedResult).reason)).toContain(why);
    };
    await cheat(m => ({ ...m, fee: CAP, sum: commitAmount(CAP) }), 'the bill does not add up');
    await cheat(m => ({ ...m, sum: commitAmount(CAP) }), 'not the one in the bill');
    await cheat(m => ({ ...m, since: new Date(Date.parse(m.since!) - 5_000).toISOString() }), 'does not have our entry time');
    // an honest mark was signed, but the fact carries the hash of another amount — the network does not accept it
    const m = lot.mark(id, 'exit'), [door, phone] = proximityPair();
    const [cosign] = await Promise.all([lot.node.meet(id, door, { with: 'driver', role: 'parking', about: markHash(m) }), atGate(w.agent, id, 'exit', phone)]);
    const forged = await lot.node.fact(id, 'left', { about: markHash(m), act: markId(m), cosign: cosign as never }, 'parking', { fee: { value: CAP, to: [w.agent.did, lot.did], commit: commitAmount(CAP) } });
    expect(forged.error).toContain('does not cover the amounts');
    await gate(id, 'exit');
    const fee = lot.stay(id)!.exit!.fee!;
    await Promise.all([waitBal(me(), a0 - fee), waitBal(them(), p0 + fee)]);
  });

  test('the phone died: exit without confirmation — the bill is correct, the person was told, the money moves after the objection period', async () => {
    const { id, a0, p0 } = await book();
    await gate(id, 'entry');
    expect((await lot.leftUnconfirmed(id)).ok).toBe(true);
    const fee = lot.stay(id)!.exit!.fee!;
    await Promise.all([waitBal(me(), a0 - fee), waitBal(them(), p0 + fee)]);
    expect(notices.filter(n => n.id === id).map(n => n.kind)).toEqual(['left_unconfirmed']);
  });

  test('stayed longer than allowed: the person was told in advance, the parking gets the cap, no more', async () => {
    const { id, a0, p0 } = await book();
    await gate(id, 'entry');
    await Promise.all([waitBal(me(), a0 - CAP), waitBal(them(), p0 + CAP)]);
    expect(notices.filter(n => n.id === id).map(n => n.kind)).toEqual(['limit_near']);
  });
});
