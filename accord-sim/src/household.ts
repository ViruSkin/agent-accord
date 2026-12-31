// A household whose things order by themselves (ADR 0110): a person with their own gateway, a refrigerator that buys food and a car that
// parks and goes to a workshop. The refrigerator and the car are agents of the network with their own keys; the person's bot only answers questions.
import { join } from 'node:path';
import { proximityPair, describePolicy, type Did, type DevicePolicy, type HashId, type Json, type KeyPair, type TrustView } from 'accord-core';
import type { Party } from '../../accord-chain/src/index.ts';
import type { Node } from '../../accord-node/src/index.ts';
import type { startServer as nodeServe } from '../../accord-node/src/index.ts';
import { Workshop } from '../../accord-node/examples/repair/workshop-service.ts';
import { Parking } from '../../accord-node/examples/parking/parking-service.ts';
import { Device, type Agent, type DeviceService } from '../../accord-agent/src/index.ts';
import type { ArbiterChoice } from '../../accord-agent/examples/commerce/buy.ts';
import { goodsForDevice } from '../../accord-agent/examples/commerce/device.ts';
import { repairForDevice } from '../../accord-agent/examples/repair/device.ts';
import { parkingForDevice } from '../../accord-agent/examples/parking/device.ts';
import { Gateway, startGateway } from '../../accord-gateway/src/index.ts';
import type { PlanPolicy } from '../../accord-node/examples/commerce.ts';
import type { BuyerSpec } from './spec.ts';
import type { Participant, SimOrg } from './world.ts';
import type { Director } from './director.ts';
import type { Rand } from './random.ts';

/** What the household needs from the world being built. */
export interface HouseholdSite {
  dir: string; spec: BuyerSpec; currency: string; policy: PlanPolicy;
  chain: { did: Did; url: string; chain: string };
  accreditor: { did: Did; url: string };
  indexers: { did: Did; url: string }[];
  /** Everyone accredited now: what the things choose from and what the services accept. */
  arbiters: ArbiterChoice; accepted: Did[];
  trust: () => TrustView;
  passport(agent: Agent, claims: Record<string, Json>): Promise<void>;
  /** An account in the world's bank from which this participant pays. */
  bank(agent: Agent, funds: number): void;
  joined(did: Did, p: Party): Party;
  add(p: Participant, keys?: KeyPair): Participant;
  org(id: string, role: string, name: string, claims: Record<string, Json>, behaviorOf: (n: Node) => Parameters<typeof nodeServe>[3], where?: Pick<Participant, 'places' | 'zone' | 'profile'>): Promise<SimOrg>;
}
export interface Household { spec: BuyerSpec; gw: Gateway; fridge: Device; car: Device; workshop: Workshop; parking: Parking; stop(): void }

const DAY = 86_400_000, MINUTE = 60_000;
const category = (value: string) => ({ path: 'category', op: 'eq' as const, value });

export async function startHousehold(s: HouseholdSite): Promise<Household> {
  const m = (amount: number) => ({ amount, currency: s.currency });
  const claims = (legal_name: string, n: string) => ({ legal_name, registration_number: n, address: 'Phuket, Thailand' });
  let workshop!: Workshop, parking!: Parking;
  const accept = { chains: [s.chain.did], arbiters: s.accepted, trust: s.trust };
  // short terms: an hour of the tariff takes ten seconds, so that the bill is visible in the demonstration
  const shopOrg = await s.org('workshop', 'workshop', 'Pit Lane Phuket', claims('Pit Lane Auto Service Co., Ltd.', '0835561000117'), n => {
    workshop = new Workshop(n, { ...accept, currency: s.currency, inspection: 300_00, max_value: 400_000_00, limit: (_item, work) => work.startsWith('brake') ? 4_500_00 : 2_500_00,
      timing: { handover_ms: 10 * MINUTE, return_ms: 60 * MINUTE, pickup_ms: 30 * MINUTE, claim_ms: MINUTE } });
    return { behavior: workshop.behavior(), extra: workshop.handlers() };
  });
  const lotOrg = await s.org('parking', 'parking', 'Andaman Mall Parking', claims('Andaman Mall Parking Co., Ltd.', '0835561000222'), n => {
    parking = new Parking(n, { ...accept, lot: 'Andaman Mall P1', places: 40, timing: { hold_ms: 5 * MINUTE, max_ms: 2 * MINUTE, claim_ms: MINUTE },
      tariff: { currency: s.currency, free_ms: 0, step_ms: 10_000, per_step: 20_00, day_ms: DAY, day_max: 400_00 } });
    return { behavior: parking.behavior(), extra: parking.handlers() };
  });

  // the person: their own gateway and passport; the power of attorney of the things is signed with it
  const gw = await Gateway.init(join(s.dir, 'household'), { zone: s.spec.zone, address: s.spec.address });
  await s.passport(gw.agent, { name: s.spec.name, birth_date: s.spec.birth_date });
  const srv = await startGateway(gw, { port: 0, chain: s.chain });
  s.joined(gw.did, gw.agent.party!);
  s.bank(gw.agent, s.spec.funds);
  s.add({ id: 'gateway', role: 'gateway', name: `Gateway of ${s.spec.name}`, did: `gateway:${gw.did}` as Did, url: gw.url ?? '', profile: { acts_as: gw.did } });
  s.add({ id: s.spec.id, role: 'buyer', name: s.spec.name, did: gw.did, url: gw.url ?? '', places: [{ name: `${s.spec.address.house} ${s.spec.address.street}`, geo: s.spec.zone, kind: 'home' }],
    profile: { area: s.spec.district, address: s.spec.address_line, phone: s.spec.address.phone } }, gw.agent.keys);

  const until = new Date(Date.now() + 365 * DAY).toISOString();
  const thing = async (id: string, kind: string, name: string, services: DeviceService[], policy: DevicePolicy, allowance: number): Promise<Device> => {
    const d = await Device.init(join(s.dir, id), services);
    for (const x of s.indexers) await d.agent.addIndexer(x.did, x.url);
    d.agent.addAccreditor(s.accreditor.did, s.accreditor.url);
    const url = await d.start({ chain: s.chain, port: 0 });
    s.joined(d.agent.did, d.agent.party!);
    await gw.devices.grant(d.pairing(), name, policy, m(allowance));
    s.add({ id, role: 'device', name, did: d.agent.did, url, profile: { kind, owner: gw.did, rules: describePolicy(policy), allowance: m(allowance) as unknown as Json } }, d.agent.keys);
    return d;
  };
  const arbiters = s.arbiters, limits = [{ per_ms: 10 * MINUTE, amount: m(1_500_00) }];
  const fridge = await thing('fridge', 'refrigerator', 'Refrigerator', [goodsForDevice({ chain: s.chain, arbiters, policy: s.policy, schema: 'food' })], { until, otherwise: 'ask', limits, rules: [
    { name: 'everyday food', service: 'commerce', filters: [{ path: 'category', op: 'in', values: ['food.dairy', 'food.eggs', 'food.bakery', 'food.drinks'] }], mode: 'auto', max: m(400_00) },
    { name: 'sweets', service: 'commerce', filters: [category('food.sweets')], mode: 'refuse' },
    { name: 'delicacies', service: 'commerce', filters: [{ path: 'category', op: 'in', values: ['food.seafood', 'food.meat'] }], mode: 'ask' }] }, 5_000_00);
  const car = await thing('car', 'car', 'Car', [
    repairForDevice({ chain: s.chain, arbiters, workshops: [{ did: workshop.did, url: shopOrg.url }] }),
    parkingForDevice({ chain: s.chain, arbiters, lots: [{ did: parking.did, url: lotOrg.url, lot: 'Andaman Mall P1' }], warn_ms: 20_000 })], { until, otherwise: 'ask', rules: [
    { name: 'parking', service: 'parking', mode: 'auto', max: m(300_00), limits: [{ per_ms: DAY, count: 500 }] },
    { name: 'small maintenance', service: 'repair', filters: [{ path: 'work', op: 'in', values: ['oil change', 'tyre rotation'] }], mode: 'auto', max: m(3_000_00), limits: [{ per_ms: DAY, count: 50 }] }] }, 20_000_00);
  return { spec: s.spec, gw, fridge, car, workshop, parking, stop: () => { fridge.stop(); car.stop(); srv.stop(true); gw.agent.close(); } };
}

/** What the things run into and how the person answers; every step follows a network event or a human pause. */
export class HouseholdLife {
  private running = true;
  private n = 0;
  constructor(readonly h: Household, private readonly d: Director, private readonly r: Rand, private readonly pause: (min: number, max: number) => Promise<unknown>, private readonly log: (s: string) => void, private readonly calm = 1) { void this.answers(); }
  stop() { this.running = false; }
  private seen(p: Party, ok: () => boolean) { return new Promise<void>(res => { if (ok()) return res(); const off = p.on(() => { if (ok()) { off(); res(); } }); }); }
  private say(e: unknown) { if (this.running) this.log(`household: ${(e as Error).message}`); }

  /** The person's bot looks at the phone after a while and answers a question; most of the time it agrees. */
  private async answers() {
    const { gw } = this.h;
    for (let seq = gw.lastSeq(); this.running;) {
      const e = await gw.nextEvent(seq); seq = e.seq;
      if (e.kind === 'device.notice') this.log(`${this.h.spec.name} is told: ${String((e.data as { title?: unknown }).title)}`);
      if (e.kind !== 'confirmation.requested') continue;
      const { id, title } = e.data as { id: string; title: string }, yes = /dispute|damage/.test(title) || this.r.chance(0.8);
      void this.pause(5, 10).then(() => { if (this.running) { this.log(`${this.h.spec.name}: "${title}" — ${yes ? 'yes' : 'no'}`); return gw.decide(id, yes); } }).catch(x => this.say(x));
    }
  }

  /** The refrigerator is out of something: it orders it; the delivery goes like any other in this world. */
  async eat(what = this.r.pick(['food.dairy', 'food.eggs', 'food.bakery', 'food.drinks', 'food.seafood', 'food.meat', 'food.dairy']), story?: 'silent' | 'lost', again = false): Promise<HashId | null> {
    const { fridge } = this.h, id = `food-${++this.n}`;
    fridge.need({ id, service: 'commerce', want: { filters: [category(what)] as unknown as Json, quantity: what === 'food.seafood' || what === 'food.meat' ? 500 : 1 }, reason: this.r.pick(['the shelf is empty', 'less than a day left', 'it expires today']) });
    const n = await fridge.until(id);
    // an arbiter lost its accreditation while the person was thinking: the seller refuses the former lot, a new order gathers a new one
    if (n.state === 'failed' && !again && /an arbiter in the lot is not on our trusted list/.test(n.reason ?? '')) { this.log(`refrigerator, ${what}: an arbiter has just lost its accreditation, ordering again`); return this.eat(what, story, true); }
    if (n.state !== 'done') { this.log(`refrigerator, ${what}: ${n.state} — ${n.reason}`); return null; }
    this.log(`refrigerator bought ${n.title}`);
    const deal = n.agreement as HashId, judged = !!fridge.agent.arbiterSeat(deal);
    const how = judged ? story ?? (this.r.chance(0.2) ? 'lost' : 'silent') : 'silent';
    this.d.adopt(deal, { story: how, buyer: null, title: n.title!, goods: 0, delivery: 0, meet: link => fridge.answerMeeting(link) });
    // nothing came: the person tells their agent, the refrigerator stops the payout and opens a dispute
    if (how === 'lost') void this.seen(fridge.agent.party!, () => fridge.agent.party!.deal(deal)!.facts.some(f => f.event === 'handed_over')).then(() => this.pause(10, 15)).then(async () => {
      const { gw } = this.h, why = 'Parcel never arrived', { fee } = await gw.devices.disputeCost(fridge.agent.did, id, why);
      await gw.devices.dispute(fridge.agent.did, id, why, fee);
    }).catch(x => this.say(x));
    return deal;
  }

  /** The car parks: books a space, passes the gate both ways, the bill is by the tariff. */
  async park(): Promise<HashId | null> {
    const { car, parking } = this.h, id = `park-${++this.n}`, stay = this.r.int(15, 45);
    car.need({ id, service: 'parking', want: { stay_ms: stay * 1000 } });
    const n = await car.until(id);
    if (n.state !== 'done') { this.log(`car, parking: ${n.state} — ${n.reason}`); return null; }
    const deal = n.agreement as HashId;
    await this.seen(parking.node.party!, () => parking.stay(deal)?.paid === true);
    await this.gate(deal, 'entry');
    this.log('car parked');
    await this.pause(stay, stay + 5);
    await this.gate(deal, 'exit');
    this.log('car left the parking and paid');
    return deal;
  }
  private async gate(id: HashId, kind: 'entry' | 'exit') {
    const { car, parking } = this.h;
    if (kind === 'exit') await this.seen(car.agent.party!, () => car.agent.party!.deal(id)!.facts.some(f => f.event === 'entered'));
    const [g, near] = proximityPair();
    const [r] = await Promise.all([parking.gate(id, kind, g), car.answerMeeting(near)]);
    if (!r.ok) throw new Error(`the gate: ${r.error}`);
  }

  /** The car found its own fault: small maintenance without a question, brakes only with the person's consent. */
  async repair(work = this.r.pick(['oil change', 'tyre rotation', 'brake pads'])): Promise<HashId | null> {
    const { car, workshop } = this.h, id = `repair-${++this.n}`, me = car.agent.party!;
    car.need({ id, service: 'repair', want: { item: 'Toyota Yaris', work, value: 250_000_00 }, reason: work === 'brake pads' ? 'pads worn to 2 mm' : '10,000 km since the last one' });
    const n = await car.until(id);
    if (n.state !== 'done') { this.log(`car, ${work}: ${n.state} — ${n.reason}`); return null; }
    this.log(`car ordered a repair: ${work}`);
    const deal = n.agreement as HashId;
    await this.seen(me, () => (me.deal(deal)?.lines ?? []).some(l => l?.payout === 1 && l.funder === 'workshop'));   // the workshop's deposit for the car
    await this.pause(5, 10);
    const defects = ['scratch on the rear bumper'];
    const meet = async (take: boolean) => {
      const [desk, near] = proximityPair();
      const [r] = await Promise.all([take ? workshop.takeIn(deal, desk) : workshop.giveBack(deal, desk), car.answerMeeting(near)]);
      if (!r.ok) throw new Error(`the workshop: ${r.error}`);
    };
    workshop.handoverAct(deal, { photos: ['sha256:' + 'a'.repeat(64)], defects });
    await meet(true);
    await this.pause(6, 12);
    const limit = work.startsWith('brake') ? 4_500_00 : 2_500_00;
    const e = await workshop.estimate(deal, { work, price: Math.round(limit * this.r.int(60, 90) / 100 / 100) * 100, ready_by: new Date(Date.now() + DAY).toISOString().slice(0, 10) });
    if (!e.ok) throw new Error(`the estimate: ${e.error}`);
    await this.seen(workshop.node.party!, () => workshop.decided(deal) !== null);
    await this.pause(10, 20);
    const done = await workshop.ready(deal);
    if (!done.ok) throw new Error(`ready: ${done.error}`);
    workshop.returnAct(deal, { photos: ['sha256:' + 'b'.repeat(64)], defects, done: work });
    await meet(false);
    this.log(`car is back from the workshop: ${work}`);
    return deal;
  }

  /** From time to time, forever. */
  run() {
    const again = async (min: number, max: number, f: () => Promise<unknown>) => { await this.pause(2, 6); while (this.running) { await f().catch(x => this.say(x)); await this.pause(min * this.calm, max * this.calm); } };
    void again(25, 60, () => this.eat());
    let trips = 0;
    void again(20, 45, () => trips++ % 3 === 1 ? this.repair() : this.park());
  }
}
