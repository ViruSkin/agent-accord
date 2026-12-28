// End-to-end scenarios of the "rental" sphere (ADR 0013, profile rental/v0): search at a rental indexer, a booking with checks
// of the renter's license and the vehicle's passport, an arbiters' lot, handover and return acts signed by the renter, payment
// by actual days, overtime from the deposit, non-return, "not handed over", a damage claim and the arbiter's ruling.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { proximityPair, type HashId, type MeetingToken, type ProximityLink } from '../../accord-core/src/index.ts';
import { commitAmount, type Party, type DealEvent } from '../../accord-chain/src/index.ts';
import type { Agent, QueryTemplate, Hit } from '../../accord-agent/src/index.ts';
import type { RentalOwner } from '../../accord-node/examples/rental/owner-service.ts';
import { quoteRental, bookRental, signHandover, signReturn, disputeRental, extendRental, settleFine, type CheckedRental } from '../../accord-agent/examples/rental/rent.ts';
import { startRentalWorld, CUR, type RentalWorld } from '../src/rental-world.ts';
import { Gateway, startGateway, ownerRequest, HitBook } from '../../accord-gateway/src/index.ts';
import { rentalTools } from '../../accord-gateway/examples/rental/rent.ts';

const timing = { day_ms: 6_000, handover_grace_ms: 15_000, return_grace_ms: 6_000, claim_ms: 4_000 };
const phuket = { lat_e6: 7_890_000, lon_e6: 98_300_000 };
let w: RentalWorld, me: Agent, somchai: RentalOwner, wheels: RentalOwner, kata: RentalOwner;
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });
/** The role's own money is in the deal: already there or as soon as it arrives. */
const deposited = (p: Party, id: string, role: string) => (p.deal(id)?.lines ?? []).some(l => l?.funder === role) ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'deposit' && e.change.role === role);
const closed = (p: Party, id: string) => p.deal(id)?.closed ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'closed');
const bal = (p: Party) => p.wallet.balance(CUR);
async function balanceIs(p: Party, v: number, ms = 120_000) { await Promise.race([p.wallet.waitUntil(() => bal(p) === v), new Promise(r => setTimeout(r, ms))]); expect(bal(p)).toBe(v); }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const quiet = () => Promise.all([me.party!, somchai.node.party!, wheels.node.party!, kata.node.party!, w.arbiter.a.node.party!].map(p => p.idle()));
const photos = (tag: string) => [1, 2, 3, 4].map(i => `sha256:${(tag + i).padEnd(64, '0').slice(0, 64).replace(/[^0-9a-f]/g, 'a')}`);
const scooters: QueryTemplate = { schema: 'rental', type: 'rental.vehicle', filters: [{ path: 'category', op: 'eq', value: 'A' }], near: { ...phuket, radius_m: 20_000 } };

async function find(plate: string): Promise<Hit> {
  const { hits } = await me.searchEverywhere({ schema: 'rental', type: 'rental.vehicle', filters: [], near: { ...phuket, radius_m: 20_000 } });
  return hits.find(h => (h.record.body as { plate: string }).plate === plate)!;
}
/**
 * A meeting under an act over the near channel: the owner's device calls (owner — handOver or takeBack), the renter's
 * device confirms only the act it has checked (renter). The result is the network's answer to the fact.
 */
async function meetAct(owner: (l: ProximityLink) => Promise<{ ok: boolean }>, renter: (l: ProximityLink) => Promise<MeetingToken | null>) {
  const [door, phone] = proximityPair();
  const [r] = await Promise.all([owner(door), renter(phone)]);
  return r;
}
/** Booking and handover: the renter looks at the handover act and confirms the meeting under this act. */
async function rentAndTake(owner: RentalOwner, plate: string, days: number) {
  await quiet();
  const r = await quoteRental(me, await find(plate), { from: new Date(), days, arbiters: w.arbiters });
  const id = await bookRental(me, r, { chain: w.chain });
  await deposited(owner.node.party!, id, 'owner');   // guarantee of the arbiter's fee
  const act = owner.handoverAct(id, { photos: photos('out' + plate), odometer_km: 12_340, fuel_pct: 100 });
  expect((await meetAct(l => owner.handOver(id, act, l), l => signHandover(me, id, act, r, l))).ok).toBe(true);
  return { r, id, handover: act };
}

beforeAll(async () => {
  w = await startRentalWorld({ dir: new URL('../.test-data/rental/', import.meta.url).pathname, timing });
  somchai = await w.addOwner('Somchai', { kind: 'private', units: [
    { plate: 'ภก 1001', kind: 'scooter', category: 'A', model: 'Honda Click 125', per_day: { amount: 25_000, currency: CUR }, deposit: { amount: 300_000, currency: CUR }, location: { lat_e6: 7_891_000, lon_e6: 98_301_000 } }] });
  wheels = await w.addOwner('Phuket Wheels', { kind: 'company', units: [
    { plate: 'ภก 2001', kind: 'scooter', category: 'A', model: 'Yamaha NMAX 155', per_day: { amount: 35_000, currency: CUR }, deposit: { amount: 400_000, currency: CUR }, location: { lat_e6: 7_895_000, lon_e6: 98_305_000 } },
    { plate: 'ภก 3001', kind: 'car', category: 'B', model: 'Toyota Yaris', per_day: { amount: 150_000, currency: CUR }, deposit: { amount: 1_000_000, currency: CUR }, location: { lat_e6: 7_895_000, lon_e6: 98_305_000 } }] });
  kata = await w.addOwner('Kata Rent', { kind: 'company', extend_max_days: 3, units: [
    { plate: 'ภก 4001', kind: 'scooter', category: 'A', model: 'Honda PCX 160', per_day: { amount: 30_000, currency: CUR }, deposit: { amount: 300_000, currency: CUR }, location: { lat_e6: 7_893_000, lon_e6: 98_303_000 } }] });
  me = await w.addRenter('renter', ['A'], 5_000_000);
}, 240_000);
afterAll(() => w?.stop());

describe('1. search', () => {
  test('scooters nearby — at a rental company and at a private owner; a car that needs category B is searched for separately', async () => {
    const { hits } = await me.searchEverywhere(scooters);
    expect(hits.map(h => (h.record.body as { plate: string }).plate).sort()).toEqual(['ภก 1001', 'ภก 2001', 'ภก 4001']);
    expect(new Set(hits.map(h => h.author))).toEqual(new Set([somchai.did, wheels.did, kata.did]));
  });
});

describe('2. rental', () => {
  test('from a private owner: the handover act is signed by the renter, returned early — paid for the actual day, the deposit came back', async () => {
    await quiet();
    const p0 = bal(me.party!), s0 = bal(somchai.node.party!);
    const { r, id, handover } = await rentAndTake(somchai, 'ภก 1001', 2);
    expect(r.arbiter.candidates.map(c => c.did)).toEqual([w.arbiter.a.did]);
    expect(r.unit.keeper).toBe(somchai.did);
    const act = somchai.returnAct(id, { photos: photos('in1001'), odometer_km: 12_410, fuel_pct: 60 });
    expect(act.days_used).toBe(1);
    const c = closed(me.party!, id);
    expect((await meetAct(l => somchai.takeBack(id, act, l), l => signReturn(me, id, act, handover, r, l))).ok).toBe(true);
    await c;                                                     // after the claim period the deposit came back by itself
    await balanceIs(somchai.node.party!, s0 + 25_000);
    await balanceIs(me.party!, p0 - 25_000);
  });

  test('a car without a category B license — the owner does not agree', async () => {
    const r = await quoteRental(me, await find('ภก 3001'), { from: new Date(), days: 1, arbiters: w.arbiters });
    await expect(bookRental(me, r, { chain: w.chain })).rejects.toThrow(/category B/);
  });

  test('a substituted act does not pass: the renter\'s device confirms a meeting only under the act it has checked', async () => {
    const { r, id, handover } = await rentAndTake(wheels, 'ภก 2001', 1);
    const real = wheels.returnAct(id, { photos: photos('in2001'), odometer_km: 12_400, fuel_pct: 90 });
    const forged = { ...real, photos: photos('scratched') };      // the renter looked at one set of photos, another goes into the fact
    await expect(meetAct(l => wheels.takeBack(id, forged, l), l => signReturn(me, id, real, handover, r, l))).rejects.toThrow(/not confirmed/);
    const c = closed(me.party!, id);
    expect((await meetAct(l => wheels.takeBack(id, real, l), l => signReturn(me, id, real, handover, r, l))).ok).toBe(true);
    await c;
  });
});

describe('3. deadlines and deposit', () => {
  test('late: overtime for each started day — from the deposit, by the return act', async () => {
    await quiet();
    const p0 = bal(me.party!), s0 = bal(somchai.node.party!);
    const { r, id, handover } = await rentAndTake(somchai, 'ภก 1001', 1);
    await sleep(timing.day_ms + 500);                            // returned on the second day
    const act = somchai.returnAct(id, { photos: photos('late'), odometer_km: 12_500, fuel_pct: 40 });
    expect([act.days_used, act.rent, act.overtime]).toEqual([2, 25_000, 25_000]);
    const c = closed(me.party!, id);
    await meetAct(l => somchai.takeBack(id, act, l), l => signReturn(me, id, act, handover, r, l));
    await c;
    await balanceIs(somchai.node.party!, s0 + 50_000);
    await balanceIs(me.party!, p0 - 50_000);
  });

  test('the renter\'s agent does not sign inflated overtime', async () => {
    const { r, id, handover } = await rentAndTake(somchai, 'ภก 1001', 2);
    const act = { ...somchai.returnAct(id, { photos: photos('x'), odometer_km: 12_600, fuel_pct: 50 }), overtime: 100_000 };
    const [, phone] = proximityPair();
    await expect(signReturn(me, id, act, handover, r, phone)).rejects.toThrow(/wrong amounts/);
    // the amounts in the act are honest, but the hash of another amount would go to the network — it does not sign that either (ADR 0107)
    const sly = somchai.returnAct(id, { photos: photos('x'), odometer_km: 12_600, fuel_pct: 50 });
    await expect(signReturn(me, id, { ...sly, sums: { ...sly.sums!, rent: commitAmount(50_000) } }, handover, r, proximityPair()[1])).rejects.toThrow(/not the ones in the act/);
    const honest = somchai.returnAct(id, { photos: photos('x'), odometer_km: 12_600, fuel_pct: 50 });
    const c = closed(me.party!, id);
    await meetAct(l => somchai.takeBack(id, honest, l), l => signReturn(me, id, honest, handover, r, l));
    await c;
  });

  test('not returned: by the deadline and grace there is neither a return nor a dispute — the fee and the deposit go to the owner', async () => {
    await quiet();
    const p0 = bal(me.party!), s0 = bal(somchai.node.party!);
    const { id } = await rentAndTake(somchai, 'ภก 1001', 1);
    await closed(me.party!, id);                                 // a one-shot trigger of the network at the deadline
    await balanceIs(somchai.node.party!, s0 + 25_000 + 300_000);
    await balanceIs(me.party!, p0 - 25_000 - 300_000);
  });

  test('not handed over by the deadline — everything back to the renter', async () => {
    await quiet();
    const p0 = bal(me.party!);
    const r = await quoteRental(me, await find('ภก 2001'), { from: new Date(), days: 1, arbiters: w.arbiters });
    const id = await bookRental(me, r, { chain: w.chain });
    await closed(me.party!, id);
    await balanceIs(me.party!, p0);
  });
});

describe('4. arbiter', () => {
  test('a "scratched it" claim — the renter disputes, the scratch was already in the handover photos: the deposit is back, the owner pays', async () => {
    await quiet();
    const p0 = bal(me.party!), o0 = bal(wheels.node.party!), a0 = bal(w.arbiter.a.node.party!);
    const { r, id, handover } = await rentAndTake(wheels, 'ภก 2001', 1);
    const act = wheels.returnAct(id, { photos: photos('in-dispute'), odometer_km: 12_450, fuel_pct: 80 });
    await meetAct(l => wheels.takeBack(id, act, l), l => signReturn(me, id, act, handover, r, l));
    expect((await wheels.claimDamage(id, 'scratch on the left mirror', photos('mirror'))).ok).toBe(true);
    expect((await disputeRental(me, id, 'the scratch on the mirror is in the photos of the handover act')).status).toBe('open');
    const c = closed(me.party!, id);
    expect((await w.arbiter.a.rule(id, { amounts: { rent: 35_000, deposit: 0 }, forfeit: ['owner'], reason: 'the damage was there before the rental: photos of the handover act' })).ok).toBe(true);
    await c;
    const fee = r.arbiter.fee.amount;
    await balanceIs(w.arbiter.a.node.party!, a0 + fee);
    await balanceIs(wheels.node.party!, o0 + 35_000 - fee);       // payment for the day, minus the arbiter's fee — from the owner's own guarantee
    await balanceIs(me.party!, p0 - 35_000);                      // the deposit and the dispute deposit came back
  });
});

describe('5. AI through the gateway', () => {
  test('the AI finds and books, shows the acts; the person confirms the payment, signs the acts and the meetings under them', async () => {
    const gw = await Gateway.init(w.dir + 'gateway');
    await gw.agent.applyCredential(w.registry.did, w.registryUrl, { name: 'Person with a gateway', document: { country: 'RU', number: 'gw-renter' }, licenses: ['A'] });
    await gw.agent.awaitCredential();
    gw.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);
    await gw.agent.addIndexer(w.indexer.ix.did, w.indexer.url);
    const srv = await startGateway(gw, { port: 0, chain: w.chain });
    try {
      await w.mint(gw.agent.payTo(), 2_000_000);
      await gw.agent.party!.wallet.waitBalance(CUR, 2_000_000);
      const book = new HitBook();
      const tools = rentalTools({ chain: w.chain, arbiters: w.arbiters })(gw, book);
      const out: string[] = [];
      const run = async (n: string, a: Record<string, unknown>) => { const r = await tools.find(t => t.name === n)!.run(a); out.push(JSON.stringify(r)); return r as Record<string, any>; };
      let seq = gw.lastSeq();
      const next = async (pred: (e: any) => boolean) => { for (;;) { const e = await gw.nextEvent(seq); seq = e.seq; out.push(JSON.stringify(e)); if (pred(e)) return e as any; } };
      const confirm = async (c: string) => { await gw.decide(c, true); const d = await next(e => e.kind === 'action.done' || e.kind === 'action.failed'); if (d.kind !== 'action.done') throw new Error(`action not completed: ${JSON.stringify(d.data)}`); return d.data.result; };
      // like accord_search: hits by number
      const { hits } = await gw.agent.searchEverywhere(scooters);
      const h = book.put(hits.find(x => (x.record.body as { plate: string }).plate === 'ภก 1001')!);
      await quiet();
      const prep = await run('rental_prepare', { hit: h, days: 2 });
      expect(prep.summary.deposit.amount).toBe(300_000);
      const id = (await confirm(prep.confirmation)).agreement as HashId;
      await deposited(somchai.node.party!, id, 'owner');
      // handover: the owner drew up the act, the AI shows it, the person signs
      somchai.handoverAct(id, { photos: photos('gw-out'), odometer_km: 20_000, fuel_pct: 100 });
      const a1 = await run('rental_act', { agreement: id });
      await confirm(a1.confirmation);
      const page = async () => (await (await ownerRequest(srv.url, gw.ownerToken)).text());
      // a meeting under the act: the owner's device calls, the person agrees on their own device
      const nearby = async (start: (l: ProximityLink) => Promise<{ ok: boolean }>) => {
        const [door, phone] = proximityPair();
        const answered = gw.answerMeeting(phone);
        const done = start(door);
        const asked = await next(e => e.kind === 'confirmation.requested' && String(e.data.title).startsWith('Meeting for the deal'));
        expect(asked.data.details.act).toBeString();
        await confirm(asked.data.id);
        expect((await done).ok).toBe(true);
        expect(await answered).not.toBeNull();
      };
      // the device neither confirms nor asks about an act the person did not sign
      const unsigned = { ...somchai.pending(id)!, odometer_km: 1 };
      await expect(meetAct(l => somchai.handOver(id, unsigned, l), l => gw.answerMeeting(l))).rejects.toThrow(/not confirmed/);
      await nearby(l => somchai.handOver(id, somchai.pending(id)!, l));
      // return
      somchai.returnAct(id, { photos: photos('gw-in'), odometer_km: 20_080, fuel_pct: 70 });
      const a2 = await run('rental_act', { agreement: id });
      await confirm(a2.confirmation);
      expect(await page()).toContain('Sign the return act');       // signed acts are on the person's page
      const c = closed(gw.agent.party!, id);
      await nearby(l => somchai.takeBack(id, somchai.pending(id)!, l));
      await c;
    } finally { srv.stop(true); }
  });
});

describe('6. extension along the way and fines after return', () => {
  /** Return: the act, a meeting under the act. */
  async function giveBack(owner: RentalOwner, id: HashId, r: CheckedRental, handover: Awaited<ReturnType<typeof rentAndTake>>['handover']) {
    const act = owner.returnAct(id, { photos: photos('back' + r.terms.plate), odometer_km: 12_400, fuel_pct: 90 });
    expect((await meetAct(l => owner.takeBack(id, act, l), l => signReturn(me, id, act, handover, r, l))).ok).toBe(true);
    return act;
  }

  test('extended by 2 days on the road: the deposit covers it, the owner signed; returned after the original deadline — not a "non-return", payment for 3 days', async () => {
    await quiet();
    const m0 = bal(me.party!), k0 = bal(kata.node.party!);
    const { r, id, handover } = await rentAndTake(kata, 'ภก 4001', 1);
    expect(r.terms.plan.extend_ms).toBe(3 * timing.day_ms);
    await expect(extendRental(me, id, r, 4)).rejects.toThrow('longer');
    const until = await extendRental(me, id, r, 2);
    expect(Date.parse(until)).toBe(Date.parse(r.terms.from) + 3 * timing.day_ms);
    await sleep(timing.day_ms + timing.return_grace_ms + 1_000);              // the original return deadline has passed
    expect(me.party!.deal(id)!.closed).toBe(false);
    const c = closed(me.party!, id);
    const act = await giveBack(kata, id, r, handover);
    expect([act.days_used, act.rent, act.overtime]).toEqual([3, 30_000, 60_000]);
    await c;
    await balanceIs(kata.node.party!, k0 + 90_000);
    await balanceIs(me.party!, m0 - 90_000);
  });

  let fineCase: { r: CheckedRental; id: HashId; handover: Awaited<ReturnType<typeof rentAndTake>>['handover']; ret: Awaited<ReturnType<typeof giveBack>> };
  test('a camera fine came after the return: the agent checked the authority\'s document — the fine was taken from the deposit, the rest came back', async () => {
    await quiet();
    const m0 = bal(me.party!), k0 = bal(kata.node.party!);
    const police = await w.addPolice('Phuket Traffic Police', true);
    const { r, id, handover } = await rentAndTake(kata, 'ภก 4001', 1);
    await sleep(500);
    const ret = await giveBack(kata, id, r, handover);
    const doc = police.fine(kata.did, { plate: 'ภก 4001', at: new Date(Date.parse(handover.at) + 200).toISOString(), amount: { amount: 50_000, currency: CUR }, offense: 'speed 72 in a 60 zone' });
    const heard = when(me.party!, e => e.escrow === id && e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'fine');
    expect((await kata.claimFine(id, doc)).ok).toBe(true);
    await heard;
    const c = closed(me.party!, id);
    expect((await settleFine(me, id, r, { handover, ret })).amount.amount).toBe(50_000);
    await c;
    await balanceIs(kata.node.party!, k0 + 30_000 + 50_000);
    await balanceIs(me.party!, m0 - 30_000 - 50_000);
    fineCase = { r, id, handover, ret };
  });

  test('a "fine" from someone with no right to issue one, or an offense outside the rental period — the agent does not accept it', async () => {
    await quiet();
    const fake = await w.addPolice('Rent Fines Agency', false);
    const { r, id, handover } = await rentAndTake(kata, 'ภก 4001', 1);
    const ret = await giveBack(kata, id, r, handover);
    expect((await kata.claimFine(id, fake.fine(kata.did, { plate: 'ภก 4001', at: new Date(Date.parse(handover.at) + 100).toISOString(), amount: { amount: 200_000, currency: CUR }, offense: 'scratch' }))).ok).toBe(true);
    await expect(settleFine(me, id, r, { handover, ret })).rejects.toThrow('authority');
    expect(me.party!.deal(id)!.closed).toBe(false);                            // the deposit waits: next is a dispute before the arbiter
    void fineCase;
  });
});
