// End-to-end scenarios of the "telecom" sphere (ADR 0075, profile telecom/v0): search for a plan by area (in another country — a local
// operator), the operator's license, activation — the eSIM profile as a document held by the subscriber, two-sided speed measurement, outages,
// a period bill with compensation for hours below the guarantee (the agent pays by itself after recalculating the bill), fair use only
// by usage records, an objection by the device's counter, termination with an act and compensation from the operator's deposit.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(180_000);
import { hashId, generateKeyPair, request, createEnvelope, HttpChannel, type HashId, type Json } from '../../accord-core/src/index.ts';
import type { Party, DealEvent } from '../../accord-chain/src/index.ts';
import type { Agent, Hit } from '../../accord-agent/src/index.ts';
import type { Operator } from '../../accord-node/examples/telecom/operator-service.ts';
import { quotePlan, signPlan, measure, contract, ownBill, endService, simOf, onTelecom, usageSeen, deviceCounted, stopTelecom, setCap, emergencyCall, signConnect, fetchAct, type TelecomNotice } from '../../accord-agent/examples/telecom/telecom.ts';
import { proximityPair } from '../../accord-core/src/index.ts';
import { overageOf, usageChainErrors, signUsage, type TelecomPlan } from '../../accord-node/examples/telecom/profile.ts';
import { startTelecomWorld, CUR, type TelecomWorld } from '../src/telecom-world.ts';

const timing = { activate_ms: 20_000, claim_ms: 3_000, hour_ms: 1_000 };
const PERIOD = 20_000, FEE = 300_000, PER_HOUR = 20_000;
const plan = (code: string, zone: string, x: Partial<TelecomPlan> = {}): TelecomPlan => ({ code, kind: 'mobile', zone, period_ms: PERIOD, fee: { amount: FEE, currency: CUR },
  speed: { down_mbps: 300, up_mbps: 50 }, priority: 'standard', guarantee: { min_down_mbps: 50, min_up_mbps: 10, min_signal: -105, free_hours: 1, per_hour: { amount: PER_HOUR, currency: CUR } }, ...x });
let w: TelecomWorld, me: Agent, andaman: Operator, siberia: Operator, pirate: Operator, wave: Operator, fiber: Operator;
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });
const notice = (pred: (n: TelecomNotice) => boolean) => new Promise<TelecomNotice>(r => { const off = onTelecom(n => { if (pred(n)) { off(); r(n); } }); });
// a 1000 MB package, over it 100 per MB, overage limit up to 50 000; another area, so as not to mix with the unlimited plan
const PACK = plan('TH-PACK', 'TH-BKK', { allowance_mb: 1_000, overage_per_mb: 100, max_cap: 50_000 });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function find(zone: string): Promise<Hit[]> {
  const { hits } = await me.searchEverywhere({ schema: 'telecom', type: 'telecom.plan', filters: [{ path: 'zone', op: 'eq', value: zone }] });
  return hits;
}
/** Subscribe to a plan: the contract, the operator's deposit, the activated fact and the subscriber's eSIM profile. */
async function connect(code: string, zone: string, area: string, o: { autopay?: boolean; cap?: number } = {}) {
  const hit = (await find(zone)).find(h => (h.record.body as { code: string }).code === code)!;
  const c = await quotePlan(me, hit, { area, arbiters: w.arbiters });
  const id = await signPlan(me, c, { chain: w.chain, autopay: o.autopay ?? true, ...(o.cap !== undefined ? { cap: o.cap } : {}) });
  return { id, c };
}

beforeAll(async () => {
  w = await startTelecomWorld({ dir: new URL('../.test-data/telecom/', import.meta.url).pathname, timing });
  andaman = await w.addOperator('Andaman Mobile', { country: 'TH', plans: [plan('TH-UNL-300', 'TH-PKT'), plan('TH-FAIR', 'TH-PKT', { fair_use: { after_gb: 1, down_mbps: 5 }, guarantee: { min_down_mbps: 20, min_up_mbps: 5, free_hours: 1, per_hour: { amount: PER_HOUR, currency: CUR } } })] });
  siberia = await w.addOperator('Siberia Tel', { country: 'RU', plans: [plan('RU-UNL-100', 'RU-NSK', { speed: { down_mbps: 100, up_mbps: 20 } })] });
  pirate = await w.addOperator('Cheap SIM', { country: 'TH', licensed: false, plans: [plan('TH-CHEAP', 'TH-PKT', { fee: { amount: 10_000, currency: CUR } })] });
  wave = await w.addOperator('Phuket Wave', { country: 'TH', plans: [plan('TH-WAVE', 'TH-PKT', { speed: { down_mbps: 500, up_mbps: 100 } }), PACK] });
  fiber = await w.addOperator('Phuket Fiber', { country: 'TH', kind: 'home', plans: [plan('TH-HOME-1G', 'TH-PKT', { kind: 'home', speed: { down_mbps: 1000, up_mbps: 500 }, guarantee: { min_down_mbps: 500, min_up_mbps: 200, free_hours: 2, per_hour: { amount: PER_HOUR, currency: CUR } } })] });
  me = await w.addSubscriber('Anna', 20_000_000);
}, 300_000);
afterAll(() => { if (me) stopTelecom(me); w?.stop(); });

describe('telecom: unlimited with a speed guarantee', () => {
  test('on arrival in Phuket the agent finds local plans by area; an operator without a telecom license is refused', async () => {
    const th = await find('TH-PKT');
    expect(th.map(h => (h.record.body as { code: string }).code).sort()).toEqual(['TH-CHEAP', 'TH-FAIR', 'TH-HOME-1G', 'TH-UNL-300', 'TH-WAVE']);
    expect(th.every(h => (h.record.body as { unlimited: boolean }).unlimited)).toBe(true);
    expect((await find('RU-NSK')).map(h => h.author)).toEqual([siberia.did]);
    const cheap = th.find(h => h.author === pirate.did)!;
    await expect(quotePlan(me, cheap, { area: 'PKT-PATONG', arbiters: w.arbiters })).rejects.toThrow('telecom license');
  });

  let id: HashId;
  test('activation: the eSIM profile is a document held by the subscriber, the activation data opens only with the device key', async () => {
    const got = notice(n => n.kind === 'sim');
    ({ id } = await connect('TH-UNL-300', 'TH-PKT', 'PKT-PATONG'));
    expect((await got).agreement).toBe(id);
    const sim = simOf(me, id)!;
    expect(sim.document.type).toBe('telecom.sim');
    expect(sim.document.holder).toBe(me.did);
    expect(andaman.deal(id)!.paid).toEqual([0]);
  });

  test('a slow measurement (signed by both sides) and an outage are hours below the guarantee; in the next period the agent pays less', async () => {
    // an overloaded cell: the measurement point sees 12 Mbit/s with a good signal — below the guarantee of 50
    andaman.setNetwork('PKT-PATONG', { down_mbps: 12, signal: -85 });
    const slow = await measure(me, id, 'down', 11);
    expect(slow.result.mbps).toBe(12);
    // a measurement in a basement (signal below the threshold) does not break the guarantee
    andaman.setNetwork('PKT-PATONG', { down_mbps: 3, signal: -118 });
    await sleep(1_100);
    await measure(me, id, 'down');
    andaman.setNetwork('PKT-PATONG', null);
    // area outage: a record in the operator's journal, to the agent by the stream
    const o = await andaman.outageStart(['PKT-PATONG', 'PKT-KATA']);
    await sleep(2_100);
    await andaman.outageEnd(o);
    await sleep(300);
    const c = contract(me, id)!;
    expect(c.outages.find(x => x.id === o)?.to).toBeTruthy();
    const mine = ownBill(me, id, 1);
    expect(mine.hours.length).toBeGreaterThanOrEqual(3);
    expect(mine.compensation).toBe(Math.min(FEE, (mine.hours.length - 1) * PER_HOUR));
    // payment for period 2 — by a one-shot trigger at the start of the period; the operator's bill matched the agent's own
    const paid = when(andaman.node.party!, e => e.kind === 'line' && (andaman.node.deals().deal(e.escrow as HashId)?.agreement.offer.terms as { period?: number } | undefined)?.period === 1);
    const ev = await paid;
    expect(ev.line!.opening!.cap).toBe(FEE - mine.compensation);
    expect(andaman.deal(id)!.bills[1]).toEqual(mine);
  });

  test('forgery: the operator does not accept a measurement with another device\'s signature or a changed speed', async () => {
    const m = await measure(me, id, 'up');
    const c = contract(me, id)!;
    const { request, createEnvelope, HttpChannel } = await import('../../accord-core/src/index.ts');
    const forged = { result: { ...m.result, mbps: 1 }, device: m.device };
    const r = await request(new HttpChannel(c.url), me.keys, createEnvelope(me.keys, { to: c.operator, type: 'telecom.probe.claim', body: { agreement: id, results: [forged] } as unknown as Json }), 'telecom.probe.claimed');
    expect((r.body as { accepted: string[] }).accepted).toEqual([]);
  });

  test('termination: an act with compensation for the last period — the agent checked and confirmed; the compensation comes from the operator\'s deposit', async () => {
    andaman.setNetwork('PKT-PATONG', { down_mbps: 8 });
    await measure(me, id, 'down'); await sleep(1_100); await measure(me, id, 'down');
    andaman.setNetwork('PKT-PATONG', null);
    const before = me.party!.wallet.balance(CUR);
    const accepted = notice(n => n.agreement === id && n.kind === 'closing');
    await endService(me, id);
    const n = await accepted;
    expect(n.detail).toContain('act accepted');
    const k = Number((me.party!.deal(id)!.facts.find(f => f.event === 'closing')!.data as { period: number }).period);
    const comp = ownBill(me, id, k + 1).compensation;
    expect(comp).toBeGreaterThan(0);
    await Promise.race([me.party!.wallet.waitUntil(() => me.party!.wallet.balance(CUR) >= before + comp), sleep(40_000)]);
    expect(me.party!.wallet.balance(CUR)).toBe(before + comp);
    expect(andaman.deal(id)!.closed).toBe(true);
  });
});

describe('telecom: fair use and the two-sided counter', () => {
  let id: HashId;
  test('the speed may be reduced only by usage records: below the threshold a slow measurement breaks the guarantee, above it does not', async () => {
    const got = notice(n => n.kind === 'sim');
    ({ id } = await connect('TH-FAIR', 'TH-PKT', 'PKT-KATA'));
    await got;
    expect(andaman.throttled(id)).toBe(false);
    const fu = notice(n => n.agreement === id && n.kind === 'threshold' && n.detail === 'fair_use');
    const recs = andaman.use(id, 1_200_000_000);   // 1.2 GB in chunks of 100 MB
    expect(recs.length).toBe(12);
    await usageSeen(me, id, recs.at(-1)!.seq);
    await fu;
    expect(andaman.throttled(id)).toBe(true);
    const m = await measure(me, id, 'down');
    expect(m.result.mbps).toBe(5);
    const c = contract(me, id)!;
    expect(c.acks.every(a => a.ok)).toBe(true);
    expect(usageChainErrors(andaman.did, c.usage)).toEqual([]);
    // a measurement at the fair use speed is not an hour below the guarantee
    expect(ownBill(me, id, 1).hours).toEqual([]);
  });

  test('the device\'s counter shows less — an objection with its own number', async () => {
    const k = Math.floor((Date.now() - Date.parse(contract(me, id)!.from)) / PERIOD);
    const total = contract(me, id)!.usage.filter(r => r.period === k).reduce((s, r) => s + r.amount, 0);
    deviceCounted(id, k, total + 50_000_000);   // the device sees 50 MB less than the record will have
    const [r] = andaman.use(id, 100_000_000);
    await usageSeen(me, id, r!.seq);
    const ack = contract(me, id)!.acks.find(a => a.seq === r!.seq)!;
    expect(ack.ok).toBe(false);
    expect(ack.own).toBe(total + 50_000_000);
    expect(andaman.deal(id)!.acks.some(a => a.seq === r!.seq && !a.ok)).toBe(true);
  });

  test('package overage: the disputed part is by the device with a tolerance, not above the limit; the chain of records cannot be forged', () => {
    const p = plan('PACK', 'TH-PKT', { allowance_mb: 1_000, overage_per_mb: 100, max_cap: 50_000 });
    const keys = andaman.node.keys;
    let prev: string | null = null;
    const recs = [600e6, 600e6, 300e6].map((amount, seq, a) => { const r = signUsage(keys, { agreement: 'x', period: 0, seq, amount, total: a.slice(0, seq + 1).reduce((s, v) => s + v, 0), prev, at: new Date().toISOString() }); prev = hashId(r as unknown as Json); return r; });
    expect(usageChainErrors(andaman.did, recs)).toEqual([]);
    expect(usageChainErrors(andaman.did, [recs[0]!, recs[2]!])).not.toEqual([]);   // a dropped record is visible
    const acks = [{ agreement: 'x', seq: 0, record: '', ok: true }, { agreement: 'x', seq: 1, record: '', ok: true }, { agreement: 'x', seq: 2, record: '', ok: false, own: 1_300e6 }];
    // total 1500 MB, device 1300 MB, tolerance 2 % → 1326 MB; over 1000 — 326 MB × 100
    expect(overageOf(p, { cap: 50_000, tolerance_bp: 200, period: 0, usage: recs, acks })).toBe(32_600);
    expect(overageOf(p, { cap: 10_000, tolerance_bp: 200, period: 0, usage: recs, acks })).toBe(10_000);
    expect(overageOf(plan('U', 'TH-PKT'), { cap: 50_000, tolerance_bp: 200, period: 0, usage: recs, acks })).toBe(0);
  });
});

describe('telecom: overage limit', () => {
  test('on reaching the limit the operator gives nothing beyond the package and sends a threshold notice; the person raised the limit — it works again', async () => {
    const got = notice(n => n.kind === 'sim');
    const { id } = await connect('TH-PACK', 'TH-BKK', 'BKK-SILOM', { autopay: false, cap: 20_000 });
    await got;
    const allow = notice(n => n.agreement === id && n.kind === 'threshold' && n.detail === 'allowance');
    const capped = notice(n => n.agreement === id && n.kind === 'threshold' && n.detail === 'cap');
    // 1500 MB requested, but only 1000 of the package and 200 MB for the 20 000 limit can be given
    const recs = wave.use(id, 1_500_000_000);
    expect(recs.length).toBe(12);
    expect(recs.at(-1)!.total).toBe(1_200_000_000);
    await Promise.all([allow, capped]);
    expect(wave.use(id, 100_000_000)).toEqual([]);
    await usageSeen(me, id, recs.at(-1)!.seq);
    await setCap(me, id, 50_000);
    const capped2 = notice(n => n.agreement === id && n.kind === 'threshold' && n.detail === 'cap');
    const more = wave.use(id, 500_000_000);
    expect(more.at(-1)!.total).toBe(1_500_000_000);
    await capped2;
    await usageSeen(me, id, more.at(-1)!.seq);
    const d = wave.deal(id)!;
    expect(overageOf(PACK, { cap: d.cap, tolerance_bp: 200, period: recs[0]!.period, usage: d.usage, acks: d.acks })).toBe(50_000);
    await expect(setCap(me, id, 60_000)).rejects.toThrow('max_cap');
  });
});

describe('telecom: home internet', () => {
  test('home internet: the first period goes to the operator only after the technician\'s act and the subscriber\'s meeting under that act', async () => {
    const dep = when(fiber.node.party!, e => e.kind === 'deposit' && e.change.role === 'operator');
    const { id } = await connect('TH-HOME-1G', 'TH-PKT', 'PKT-RAWAI-H7', { autopay: false });
    await dep;
    expect(fiber.deal(id)!.act).toBeUndefined();
    expect(simOf(me, id)).toBeNull();
    const act = fiber.connectAct(id, { photos: ['sha256:' + 'ab'.repeat(32), 'sha256:' + 'cd'.repeat(32)] });
    expect((await fetchAct(me, id)).pending).toEqual(act);
    // the subscriber's device does not confirm an act for another address
    const [, phone0] = proximityPair();
    await expect(signConnect(me, id, { ...act, area: 'PKT-PATONG' }, phone0)).rejects.toThrow('this address');
    const on = notice(n => n.agreement === id && n.kind === 'activated');
    const released = Promise.race([when(fiber.node.party!, e => e.escrow === id && e.kind === 'released'), sleep(60_000).then(() => null)]);
    const [door, phone] = proximityPair();
    const [r, t] = await Promise.all([fiber.connect(id, act, door), signConnect(me, id, act, phone)]);
    expect(t).not.toBeNull();
    expect(r.ok).toBe(true);
    await on;
    expect(fiber.deal(id)!.act).toEqual(act);
    expect(await released).not.toBeNull();
  });
});

describe('telecom: emergency call', () => {
  test('without a contract, passport or money — through any operator nearby, only to the area\'s emergency service, with a cell mark', async () => {
    const desk = await w.addEmergency('Phuket Rescue 1669', ['PKT-PATONG', 'PKT-KATA']);
    // an organization without the claim agency: emergency does not become an emergency service
    await expect(w.addEmergency('Free Calls Ltd', ['PKT-PATONG'], true)).rejects.toThrow('not an emergency service');
    // a tourist's device: a fresh key, no passport, no profile, no money; the network nearby is Phuket Wave
    const phone = generateKeyPair();
    const op = { did: wave.did, url: String(wave.node.config().public_url) };
    const got = new Promise<{ caller: string; area: string; text: string; operator: string }>(r => { const off = desk.onCall(c => { off(); r(c); }); });
    const res = await emergencyCall(phone, op, { area: 'PKT-PATONG', text: 'Road accident on Patong Beach Rd, two injured' });
    expect(res.service.did).toBe(desk.did);
    expect(res.answer.type).toBe('emergency.accepted');
    const c = await got;
    expect(c).toMatchObject({ caller: phone.did, area: 'PKT-PATONG', operator: wave.did });
    expect(c.text).toContain('Road accident');
    // the free channel cannot serve as ordinary internet: not an emergency service address — refusal
    const bogus = createEnvelope(phone, { to: andaman.did, type: 'emergency.call', body: { text: 'hi' } });
    await expect(request(new HttpChannel(op.url), phone, createEnvelope(phone, { to: wave.did, type: 'telecom.emergency', body: { area: 'PKT-PATONG', call: bogus as unknown as Json } }), 'telecom.emergency')).rejects.toThrow('emergency service');
    // in an area without a service — an honest refusal, not silence
    await expect(emergencyCall(phone, op, { area: 'BKK-SILOM', text: 'help' })).rejects.toThrow('no emergency service');
  });
});
