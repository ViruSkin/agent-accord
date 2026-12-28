// End-to-end scenarios of the "group tours" sphere (ADR 0088, profile tours/v0): a tour in the catalog, a booking is the tourist's own
// deal with the guide, a network group with a threshold: at the moment of decision the network counts the payments admitted by the guide. Filled — payment
// to the guide on attendance by a meeting, no-shows get theirs back by the end; not filled — back to everyone by itself; withdrawing before the decision frees
// the place; a full group — no quote; cancelled by the guide — back to everyone.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(240_000);
import { proximityPair } from '../../accord-core/src/index.ts';
import type { Agent, Hit } from '../../accord-agent/src/index.ts';
import { quoteTrip, bookTrip, cancelBooking, arrive } from '../../accord-agent/examples/tours/tour.ts';
import type { Guide, TripSpec } from '../../accord-node/examples/tours/guide-service.ts';
import { startToursWorld, CUR, type ToursWorld } from '../src/tours-world.ts';

let w: ToursWorld, guide: Guide, anna: Agent, boris: Agent, vera: Agent, gleb: Agent;
const PRICE = 30_000, FUNDS = 100_000;
const spec = (code: string, x: Partial<TripSpec>): TripSpec => ({ code, title: 'Kayaks among the cliffs of the bay', place: 'Krabi', starts_in_ms: 50_000, duration_ms: 15_000, decide_before_ms: 15_000,
  price: { amount: PRICE, currency: CUR }, min: 3, max: 5, ...x });
const bal = (a: Agent) => a.party!.wallet.balance(CUR);
async function hit(code: string): Promise<Hit> {
  const { hits } = await anna.searchEverywhere({ schema: 'tours', type: 'tour.trip', filters: [{ path: 'place', op: 'eq', value: 'Krabi' }] });
  return hits.find(h => (h.record.body as { code: string }).code === code)!;
}
const book = async (a: Agent, code: string) => bookTrip(a, await quoteTrip(a, await hit(code)), { chain: w.chain });
const settle = (...as: Agent[]) => Promise.all(as.map(a => a.party!.idle()));

beforeAll(async () => {
  w = await startToursWorld({ dir: new URL('../.test-data/tours/', import.meta.url).pathname });
  guide = await w.addGuide('Krabi Kayak Tours');
  anna = await w.addTourist('Anna', FUNDS); boris = await w.addTourist('Boris', FUNDS); vera = await w.addTourist('Vera', FUNDS); gleb = await w.addTourist('Gleb', FUNDS);
}, 300_000);
afterAll(() => { w?.stop(); });

describe('group tours', () => {
  test('the group filled up by the moment of decision; attendance by a meeting — payment to the guide; a no-show gets hers back by the end of the tour', async () => {
    await guide.addTrip(spec('KRB-ISL', {}), w.indexer.ix.did);
    const g0 = guide.node.party!.wallet.balance(CUR);
    const [a, b, v] = [await book(anna, 'KRB-ISL'), await book(boris, 'KRB-ISL'), await book(vera, 'KRB-ISL')];
    for (const x of [a, b, v]) expect(await x.outcome).toEqual({ result: 'reached', count: 3 });
    for (const [t, x] of [[anna, a], [boris, b]] as const) {
      const [door, phone] = proximityPair();
      const [r] = await Promise.all([guide.checkIn(x.id, door), arrive(t, x.id, phone)]);
      expect(r.ok).toBe(true);
    }
    await guide.node.party!.wallet.waitBalance(CUR, g0 + 2 * PRICE);
    // Vera did not come: by the end of the tour her payment came back by itself
    await vera.party!.wallet.waitBalance(CUR, FUNDS);
    await settle(anna, boris, vera);
    expect([bal(anna), bal(boris), bal(vera)]).toEqual([FUNDS - PRICE, FUNDS - PRICE, FUNDS]);
    expect(guide.node.party!.wallet.balance(CUR)).toBe(g0 + 2 * PRICE);
  });

  test('the group did not fill up by the deadline — everything back to everyone at the moment of decision', async () => {
    await guide.addTrip(spec('KRB-NIGHT', { title: 'Night plankton', starts_in_ms: 40_000 }), w.indexer.ix.did);
    const [g, v] = [await book(gleb, 'KRB-NIGHT'), await book(vera, 'KRB-NIGHT')];
    for (const x of [g, v]) expect(await x.outcome).toEqual({ result: 'refunded', reason: 'the group did not fill up: 2 of 3' });
    await gleb.party!.wallet.waitBalance(CUR, FUNDS); await vera.party!.wallet.waitBalance(CUR, FUNDS);
  });

  test('a full group — no quote; withdrawal before the decision — money back and the place is free; cancelled by the guide — back to everyone', async () => {
    await guide.addTrip(spec('KRB-CAVE', { title: 'Caves by boat', min: 2, max: 2, starts_in_ms: 60_000, decide_before_ms: 20_000 }), w.indexer.ix.did);
    const a0 = bal(anna);
    const a = await book(anna, 'KRB-CAVE'), b = await book(boris, 'KRB-CAVE');
    await settle(anna, boris); await guide.node.party!.idle();
    await expect(quoteTrip(gleb, await hit('KRB-CAVE'))).rejects.toThrow('places');
    expect((await cancelBooking(boris, b.id)).ok).toBe(true);
    expect(await b.outcome).toEqual({ result: 'refunded', reason: 'withdrawn before the decision' });
    await guide.node.party!.idle();
    const g = await book(gleb, 'KRB-CAVE');
    for (const x of [a, g]) expect(await x.outcome).toEqual({ result: 'reached', count: 2 });
    // after the decision there is no changing one's mind: the payment is held until the meeting or the end
    expect(await guide.cancelTrip('KRB-CAVE')).toBe(3);
    await anna.party!.wallet.waitBalance(CUR, a0); await gleb.party!.wallet.waitBalance(CUR, FUNDS);
    await boris.party!.wallet.waitBalance(CUR, FUNDS - PRICE);
  });
});
