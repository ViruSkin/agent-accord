// End-to-end "travel" scenarios (travel/v0, ADR 0112): stations post once when a trip left and arrived, every deal is settled by it;
// compensation comes by itself; a missed connection between different carriers returns the fare and the agent books the next trip.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(90_000);
import { proximityPair, selectDisclosures, type Did, type HashId } from '../../accord-core/src/index.ts';
import type { Party } from '../../accord-chain/src/index.ts';
import type { Node } from '../../accord-node/src/index.ts';
import { startWorld, CUR, type World } from '../src/world.ts';
import { Station } from '../../accord-node/examples/travel/station.ts';
import { Carrier, type StationRef, type Trip } from '../../accord-node/examples/travel/carrier-service.ts';
import { quoteTrip, bookTrip, bookJourney, cancelTrip, atDoor, disputeTrip, watchTrips, type TripNotice, type Want } from '../../accord-agent/examples/travel/travel.ts';

const MIN = 60_000, base = Math.ceil(Date.now() / MIN) * MIN, iso = (min: number) => new Date(base + min * MIN).toISOString();
const tiers = [{ late_min: 60, amount: 20_000 }, { late_min: 120, amount: 30_000 }];
const trip = (code: string, from: string, to: string, dep: number, arr: number, o: Partial<Trip> = {}): Trip =>
  ({ trip: code, from, to, departs_at: iso(dep), arrives_at: iso(arr), seats: 5, fare: 100_000, currency: CUR, tiers, refund_late_min: 120, ...o });
const trains = [trip('R1', 'HILL', 'HUB', 60, 120), trip('R2', 'HILL', 'HUB', 60, 120), trip('R3', 'HILL', 'HUB', 60, 120, { seats: 1 }), trip('R4', 'HILL', 'HUB', 60, 120), trip('R5', 'HILL', 'HUB', 60, 120)];
const flights = [trip('F1', 'HUB', 'COAST', 180, 260, { tiers: [] }), trip('F2', 'HUB', 'COAST', 180, 260, { tiers: [] }), trip('F9', 'HUB', 'COAST', 420, 500, { tiers: [], fare: 110_000 })];

let w: World, hill: Station, hub: Station, coast: Station, rail: Carrier, air: Carrier, railUrl: string, airUrl: string, off: () => void;
const notices: TripNotice[] = [], waiting = new Set<() => void>();
const notice = (ok: (n: TripNotice) => boolean) => new Promise<TripNotice>(r => { const f = () => { const n = notices.find(ok); if (n) { waiting.delete(f); r(n); } }; waiting.add(f); f(); });
const bal = (p: Party) => p.wallet.balance(CUR), waitBal = (p: Party, v: number) => p.wallet.waitUntil(() => bal(p) === v).then(() => expect(bal(p)).toBe(v));
const until = (p: Party, ok: () => boolean) => new Promise<void>(r => { if (ok()) return r(); const o = p.on(() => { setTimeout(() => { if (ok()) { o(); r(); } }, 50); }); });
const me = () => w.agent.party!;
const want = (code: string): Want => { const t = [...trains, ...flights].find(x => x.trip === code)!, r = trains.includes(t); return { carrier: { did: (r ? rail : air).did as Did, url: r ? railUrl : airUrl }, trip: code, from: t.from, to: t.to, max: 150_000 }; };
const arbiters = () => w.buyerArbiters;

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/travel/', import.meta.url).pathname, buyerFunds: 3_000_000 });
  await w.accreditChain(w.verifier.did, ['verifier']);                    // stations post under the limit of their passports
  const station = async (code: string) => { const o = await w.org(`st-${code}`, { legal_name: `${code} station`, station: code }, () => ({ behavior: {} })); expect((await o.node.bindPassport()).error).toBe(null); return new Station(o.node, code); };
  hill = await station('HILL'); hub = await station('HUB'); coast = await station('COAST');
  const ref = (s: Station): StationRef => { const c = s.node.credentialState()!; return { code: s.code, did: s.did as Did, credential: { credential: c.credential!, disclosures: selectDisclosures(c.disclosures!, ['station', 'legal_name']) } }; };
  const make = async (name: string, trips: Trip[]) => {
    let c!: Carrier;
    const o = await w.org(name, { legal_name: name }, (n: Node) => { c = new Carrier(n, { chains: [w.chain.did], arbiters: w.shopArbiterPolicy.arbiters, trips, stations: [ref(hill), ref(hub), ref(coast)], change_min: 20,
      timing: { cancel_before_ms: 1_000, deposit_ms: 30_000, claim_ms: 4_000, silent_after_ms: 1_000 } }); return { behavior: c.behavior() }; });
    await w.mint(c.node.payTo(), 1_000_000); await c.node.party!.wallet.waitBalance(CUR, 1_000_000);
    return { c, url: o.url };
  };
  ({ c: rail, url: railUrl } = await make('rail', trains));
  ({ c: air, url: airUrl } = await make('air', flights));
  w.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);
  await w.agent.connectChain({ url: w.chain.url, chain: w.chain.chain });
  off = watchTrips(w.agent, n => { notices.push(n); for (const f of [...waiting]) f(); }, { chain: w.chain, arbiters: arbiters(), options: () => [want('F9')] });
}, 300_000);
afterAll(() => { off?.(); w?.stop(); });

const book = async (code: string) => bookTrip(w.agent, await quoteTrip(w.agent, want(code), { arbiters: arbiters() }), w.chain);
const secured = (c: Carrier, id: HashId, lines: number) => until(me(), () => (me().deal(id)?.lines ?? []).filter(l => l?.funder === 'carrier').length === lines);
async function board(c: Carrier, id: HashId) { const [door, phone] = proximityPair(); const [r] = await Promise.all([c.board(id, door), atDoor(w.agent, id, phone)]); expect(r.ok).toBe(true); }
const at = (code: string) => [...trains, ...flights].find(x => x.trip === code)!;
const left = (s: Station, code: string, v: { late_min: number } | { cancelled: 1 }) => s.post({ trip: code, what: 'departure', at: at(code).departs_at }, v);
const came = (s: Station, code: string, v: { late_min: number }) => s.post({ trip: code, what: 'arrival', at: at(code).arrives_at }, v);
const settle = () => Promise.all([me().idle(), rail.node.party!.idle(), air.node.party!.idle()]);

describe('travel', () => {
  test('two legs on two carriers, on time: each is paid after the arrival, the compensation returns to the carrier', async () => {
    await settle();
    const m0 = bal(me()), r0 = bal(rail.node.party!), a0 = bal(air.node.party!);
    const [one, two] = await bookJourney(w.agent, [want('R1'), want('F1')], { chain: w.chain, arbiters: arbiters() }) as [HashId, HashId];
    await secured(rail, one, 3); await secured(air, two, 1);
    await board(rail, one);
    expect((await left(hill, 'R1', { late_min: 0 })).ok).toBe(true);
    expect((await came(hub, 'R1', { late_min: 30 })).ok).toBe(true);       // 40 minutes are left to change — the connection holds
    await board(air, two);
    expect((await came(coast, 'F1', { late_min: 5 })).ok).toBe(true);
    await Promise.all([waitBal(me(), m0 - 200_000), waitBal(rail.node.party!, r0 + 100_000), waitBal(air.node.party!, a0 + 100_000)]);
    expect((await came(hub, 'R1', { late_min: 0 })).error).toContain('already posted');
  });

  test('the first leg is 90 minutes late: compensation at once, the fare of the missed flight comes back, the agent books the next one', async () => {
    await settle();
    const m0 = bal(me()), r0 = bal(rail.node.party!);
    const [one, two] = await bookJourney(w.agent, [want('R2'), want('F2')], { chain: w.chain, arbiters: arbiters() }) as [HashId, HashId];
    await secured(rail, one, 3); await secured(air, two, 1);
    await board(rail, one);
    expect((await came(hub, 'R2', { late_min: 90 })).ok).toBe(true);
    expect((await notice(n => n.id === two && n.kind === 'missed_connection')).text).toContain('R2');
    const again = await notice(n => n.id === two && (n.kind === 'rebooked' || n.kind === 'not_rebooked'));
    expect(again.kind).toBe('rebooked');
    // the fare of R2, the first step of its compensation, the fare of F9
    await Promise.all([waitBal(me(), m0 - 100_000 + 20_000 - 110_000), waitBal(rail.node.party!, r0 + 100_000 - 20_000)]);
    expect(air.free(at('F2'))).toBe(5);
    expect((await cancelTrip(w.agent, again.by!)).ok).toBe(true);
    await waitBal(me(), m0 - 80_000);
  });

  test('one word of the station about a cancelled trip: everyone gets the fare and the whole compensation', async () => {
    await settle();
    const m0 = bal(me()), r0 = bal(rail.node.party!);
    const ids = [await book('R4'), await book('R4')];
    for (const id of ids) await secured(rail, id, 3);
    expect((await left(hill, 'R4', { cancelled: 1 })).ok).toBe(true);
    await Promise.all([waitBal(me(), m0 + 2 * 50_000), waitBal(rail.node.party!, r0 - 2 * 50_000)]);
  });

  test('the last seat: cancelled for free — on sale again; a no-show pays the fare', async () => {
    await settle();
    const m0 = bal(me()), r0 = bal(rail.node.party!);
    const a = await book('R3');
    await expect(book('R3')).rejects.toThrow('no seats');
    expect((await cancelTrip(w.agent, a)).ok).toBe(true);
    await waitBal(me(), m0);
    await until(rail.node.party!, () => rail.free(at('R3')) === 1);
    const b = await book('R3'); await secured(rail, b, 3);
    expect((await left(hill, 'R3', { late_min: 0 })).ok).toBe(true);
    expect((await came(hub, 'R3', { late_min: 200 })).ok).toBe(true);      // late, but the passenger was not on board
    await Promise.all([waitBal(me(), m0 - 100_000), waitBal(rail.node.party!, r0 + 100_000)]);
  });

  test('not let on board: the arbiter returns the fare and awards the compensation', async () => {
    await settle();
    const m0 = bal(me()), r0 = bal(rail.node.party!);
    const id = await book('R5'); await secured(rail, id, 3);
    expect((await disputeTrip(w.agent, id, 'the seat was sold twice, they did not let me in')).status).toBe('open');
    const drawn = await w.agent.drawnArbiter(id), arb = w.arbiters.find(x => x.a.did === drawn.did)!.a;
    expect((await came(hub, 'R5', { late_min: 0 })).ok).toBe(true);        // the money does not move while the dispute is open
    expect((await arb.rule(id, { amounts: { fare: 0, comp_0: 20_000, comp_1: 30_000 }, forfeit: ['carrier'], reason: 'the carrier confirmed the overbooking' })).ok).toBe(true);
    await waitBal(me(), m0 + 50_000);
    expect(bal(rail.node.party!)).toBeLessThan(r0 - 50_000);               // and the arbiter's fee
  });

  test('the stations are silent: whoever did not travel gets the money back; a carrier cannot be its own station', async () => {
    await settle();
    const m0 = bal(me());
    const soon = { ...trip('R6', 'HILL', 'HUB', 0, 0), departs_at: new Date(Date.now() + 20_000).toISOString(), arrives_at: new Date(Date.now() + 21_000).toISOString() };
    trains.push(soon);
    const id = await book('R6');
    await until(me(), () => !!me().deal(id)?.closed);
    await waitBal(me(), m0);
    const honest = rail.opts.stations;
    const c = rail.node.credentialState()!;
    (rail.opts as { stations: StationRef[] }).stations = honest.map(s => s.code === 'HUB' ? { code: 'HUB', did: rail.did as Did, credential: { credential: c.credential!, disclosures: selectDisclosures(c.disclosures!, ['legal_name']) } } : s);
    await expect(quoteTrip(w.agent, want('R1'), { arbiters: arbiters() })).rejects.toThrow('not that station');
    (rail.opts as { stations: StationRef[] }).stations = honest;
  });
});
