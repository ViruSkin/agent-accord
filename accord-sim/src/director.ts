// World director: buyer bots with different needs, and stories that sometimes do not go to plan.
// Shops, couriers and arbiters react to events of the Accord network and to cases immediately, by subscription, with a
// human-like pause (pauses set the pace of the story; they are not timer-based state checks).
import { proximityPair, type Did, type HashId, type Json, type MeetingToken, type ProximityLink } from 'accord-core';
import type { DealEvent, PlanPublic } from '../../accord-chain/src/index.ts';
import { quotePurchase, executePurchase, disputeDeposit } from '../../accord-agent/examples/commerce/buy.ts';
import type { QueryTemplate } from '../../accord-agent/src/index.ts';
import type { SimWorld, SimBuyer } from './world.ts';
import { HouseholdLife } from './household.ts';
import { SpheresLife } from './spheres/index.ts';
import { makeRand, type Rand } from './random.ts';

/** How the deal will go. */
export type Story =
  | 'happy'        // received, all is well, a review
  | 'silent'       // the buyer is silent — the payout happens by itself when the time after "delivered" runs out
  | 'wrong_item'   // the wrong item arrived — a dispute, the arbiter sides with the buyer
  | 'lost'         // the courier lost the parcel — a dispute, the insurer indemnifies the shop (if insured)
  | 'settlement';  // they settled: part to the shop, the rest to the buyer

export interface DirectorOptions {
  /** How many times faster than the "human" pace (1 — pauses in seconds). */
  speed?: number;
  /** How many times longer the pauses between purchases are (1 — a purchase per person every minute or minute and a half). The stories themselves keep their pace. */
  calm?: number;
  seed?: number;
  /** Shares of the stories. */
  mix?: Partial<Record<Story, number>>;
  log?: (s: string) => void;
}

/** The story of a deal and its amounts (hidden on the network — the director remembers them from the quotes). */
export interface Plan { story: Story; /** null — a device agent bought it. */ buyer: SimBuyer | null; title: string; goods: number; delivery: number; meet(link: ProximityLink): Promise<MeetingToken | null>; /** The courier has rung: somebody comes to the door. */ door?(): Promise<void> }
/** A deal fact from a network event. */
const factOf = (e: DealEvent) => e.kind === 'fact' ? e.change.fact as { event: string; role: string; data: Record<string, Json> } | null : null;
interface Need { label: string; schema: 'goods' | 'food'; query: (r: Rand) => QueryTemplate['filters']; quantity: (r: Rand) => number; big?: boolean }

const q = (path: string, op: 'eq' | 'range', v: unknown) => (op === 'eq' ? { path, op, value: v } : { path, op, ...(v as object) }) as never;
const NEEDS: Need[] = [
  { label: 'groceries', schema: 'food', query: r => [q('category', 'eq', r.pick(['food.dairy', 'food.drinks', 'food.snacks', 'food.bakery', 'food.produce', 'food.meat', 'food.seafood', 'food.grocery', 'food.frozen', 'food.eggs', 'food.sweets']))], quantity: r => r.int(1, 3) },
  { label: 'something without milk or gluten', schema: 'food', query: () => [{ path: 'specs.allergens', op: 'none', values: ['milk', 'gluten'] } as never], quantity: () => 2 },
  { label: 'clothes', schema: 'goods', query: r => [q('category', 'eq', r.pick(['apparel.tshirts', 'apparel.shorts', 'apparel.hoodies', 'apparel.outerwear', 'apparel.sportswear'])), q('variants.attributes.size', 'eq', r.pick(['S', 'M', 'L']))], quantity: () => 1 },
  { label: 'shoes', schema: 'goods', query: r => { const s = r.int(37, 44); return [q('category', 'eq', 'apparel.shoes'), q('variants.attributes.size_eu', 'range', { min: s, max: s })]; }, quantity: () => 1 },
  { label: 'gadget', schema: 'goods', query: r => [q('category', 'eq', r.pick(['electronics.audio', 'electronics.phones', 'electronics.laptops', 'electronics.tablets', 'electronics.accessories']))], quantity: () => 1, big: true },
  { label: 'kitchen appliance', schema: 'goods', query: r => [q('category', 'eq', r.pick(['electronics.kitchen', 'electronics.climate', 'electronics.cleaning']))], quantity: () => 1 },
  { label: 'furniture', schema: 'goods', query: r => [q('category', 'eq', r.pick(['home.furniture', 'home.textile', 'home.lighting']))], quantity: () => 1, big: true },
  { label: 'big appliance', schema: 'goods', query: () => [q('category', 'eq', 'electronics.appliances')], quantity: () => 1, big: true },
  { label: 'DIY', schema: 'goods', query: r => [q('category', 'eq', r.pick(['paint.interior', 'lighting.bulbs', 'tools.power', 'garden.hoses', 'fasteners.screws']))], quantity: r => r.int(1, 2) },
];
const DEFAULT_MIX: Record<Story, number> = { happy: 60, silent: 12, wrong_item: 10, lost: 8, settlement: 10 };

export class Director {
  readonly plans = new Map<HashId, Plan>();
  readonly outcomes: { id: HashId; story: Story; state: string; title: string }[] = [];
  readonly home: HouseholdLife;
  readonly spheres: SpheresLife;
  private handed = new Set<HashId>();
  private r: Rand;
  private speed: number;
  private calm: number;
  private mix: Record<Story, number>;
  private stops: (() => void)[] = [];
  private running = false;
  private closedListeners = new Set<(o: Director['outcomes'][number]) => void>();
  private log: (s: string) => void;

  constructor(readonly w: SimWorld, o: DirectorOptions = {}) {
    this.r = makeRand(o.seed ?? 7);
    this.speed = o.speed ?? 1; this.calm = o.calm ?? 1;
    this.mix = { ...DEFAULT_MIX, ...o.mix };
    this.log = o.log ?? (() => {});
    this.wireShops(); this.wireCarriers(); this.wireArbiters(); this.wireBuyers();
    this.home = new HouseholdLife(w.household, this, makeRand((o.seed ?? 7) + 1), (a, b) => this.pause(a, b), this.log, this.calm);
    this.spheres = new SpheresLife(w.spheres, { r: makeRand((o.seed ?? 7) + 2), pause: (a, b) => this.pause(a, b), log: this.log, patience: this.calm > 1 ? 5 : 1 }, this.calm, w.spheres.length ? undefined : w.peopled);
  }

  /** A human pause: from min to max seconds, sped up. */
  private pause(min: number, max: number) { return Bun.sleep(Math.round(this.r.int(min * 1000, max * 1000) / this.speed)); }
  private plan(id: HashId) { return this.plans.get(id); }
  onClosed(fn: (o: Director['outcomes'][number]) => void) { this.closedListeners.add(fn); return () => this.closedListeners.delete(fn); }

  /** The shop packs and hands the order over, once. */
  private handOver(s: SimWorld['shops'][number], id: HashId) {
    // every node hears of every deal on the network: only the shop of this one acts
    if (this.handed.has(id) || !s.node.deals().deal(id)) return;
    this.handed.add(id);
    void this.pause(2, 6).then(() => s.node.fact(id, 'handed_over').catch(() => {}));
  }
  /** A deal somebody else concluded (a device agent): it goes on like the others. */
  adopt(id: HashId, p: Plan) {
    this.plans.set(id, p);
    for (const s of this.w.shops) this.handOver(s, id);
  }

  // ---------- shops: pack and hand over, agree to a settlement ----------
  private wireShops() {
    for (const s of this.w.shops) this.stops.push(s.node.onEscrow(e => {
      const f = factOf(e), p = this.plan(e.escrow as HashId);
      if (e.kind === 'opened' && p) this.handOver(s, e.escrow as HashId);
      if (f?.event === 'settlement' && f.role === 'buyer' && p)
        void this.pause(2, 5).then(() => s.node.fact(e.escrow as HashId, 'settlement', f.data).catch(() => {}));
    }));
  }

  // ---------- couriers: pick up and deliver (or lose) ----------
  private wireCarriers() {
    for (const c of this.w.carriers) this.stops.push(c.node.onEscrow(e => {
      const f = factOf(e), p = this.plan(e.escrow as HashId);
      // at the door the courier calls the buyer's phone over the near channel and the buyer confirms the meeting (ADR 0026):
      // "delivered" carries the buyer's signature — it also triggers the payout at the deadline if the buyer stays silent
      if (f?.event === 'handed_over' && p && p.story !== 'lost' && c.node.deals().deal(e.escrow as HashId))
        void this.pause(4, 10).then(() => this.deliver(c.node, e.escrow as HashId, p)).catch(e2 => this.log(`delivery: ${(e2 as Error).message}`));
      if (f?.event === 'settlement' && f.role === 'buyer' && p)
        void this.pause(2, 5).then(() => c.node.fact(e.escrow as HashId, 'settlement', f.data).catch(() => {}));
    }));
  }

  // ---------- arbiters: examine the case and rule ----------
  private wireArbiters() {
    // a case is told about at every change of it: it is ruled on once, some time after the last one
    const turns = new Map<HashId, number>();
    for (const { a } of this.w.arbiters) this.stops.push(a.onCase(c => {
      if (c.status !== 'open' || !c.opened_by) return;
      const id = c.agreement as HashId, p = this.plan(id);
      const plan = ((a.node.deals().deal(id)?.agreement.offer.terms as { payment?: { plan?: PlanPublic } } | null)?.payment?.plan);
      if (!p || !plan) return;
      const insured = plan.payouts.some(x => x.from_deposit === 'insurer');
      const turn = (turns.get(id) ?? 0) + 1;
      turns.set(id, turn);
      void this.pause(5, 10).then((): Promise<unknown> | void => turns.get(id) !== turn || a.case(id)?.status === 'ruled' ? undefined : p.story === 'lost'
        ? a.rule(id, { amounts: { seller: 0, carrier: 0, ...(insured ? { indemnity: p.goods } : {}) }, forfeit: ['carrier'], reason: 'Parcel lost in transit: buyer refunded, carrier at fault' + (insured ? ', seller compensated by the insurer' : '') })
        : a.rule(id, { amounts: { seller: 0, carrier: p.delivery }, forfeit: ['seller'], reason: 'Wrong item delivered: buyer refunded for the goods, delivery paid' })).catch(e => this.log(`arbiter: ${(e as Error).message}`));
    }));
  }

  // ---------- buyers: reaction to delivery and closing ----------
  private wireBuyers() {
    for (const b of this.w.buyers) this.stops.push(b.onDeals((e: DealEvent) => {
      const id = e.escrow as HashId, p = this.plan(id), f = factOf(e);
      if (!p || p.buyer !== b) return;
      if (f?.event === 'delivered') {
        if (p.story === 'happy') void this.pause(3, 8).then(() => b.agent.deals.fact(id, 'received').catch(() => {}));
        if (p.story === 'wrong_item') void this.pause(3, 6).then(() => this.dispute(b, id, p, 'Received the wrong item'));
        // damaged packaging: 70% to the shop, delivery paid in full
        if (p.story === 'settlement') void this.pause(3, 6).then(() => this.settle(b, id, Math.round(p.goods * 0.7), p.delivery));
      }
      if (f?.event === 'handed_over' && p.story === 'lost')
        void this.pause(10, 15).then(() => this.dispute(b, id, p, 'Parcel never arrived'));
      if (e.kind === 'closed' && !this.outcomes.some(o => o.id === id)) {
        const refunded = (e.change.closure as { refunded?: boolean } | null)?.refunded === true;
        const o = { id, story: p.story, state: refunded ? 'refunded' : 'settled', title: p.title };
        this.outcomes.push(o);
        for (const fn of this.closedListeners) fn(o);
        this.log(`closed [${p.story}] ${p.title}: ${o.state}`);
        void this.pause(2, 6).then(() => this.review(b, id, p));
      }
    }));
  }

  private async deliver(node: SimWorld['carriers'][number]['node'], id: HashId, p: Plan) {
    await p.door?.();
    const [door, phone] = proximityPair();
    const [cosign] = await Promise.all([node.meet(id, door, { with: 'buyer' }), p.meet(phone)]);
    await node.fact(id, 'delivered', { cosign: cosign as unknown as Json });
  }

  /** Settlement: the shop's and the carrier's amounts are hidden on the network but open to all three parties. */
  private settle(b: Pick<SimBuyer, 'agent'>, id: HashId, seller: number, carrier: number) {
    const roles = b.agent.deals.agreement(id)!.offer.roles;
    const all = [roles.buyer, roles.seller, roles.carrier].filter((x): x is Did => !!x);
    return b.agent.deals.fact(id, 'settlement', {}, undefined, { seller: { value: seller, to: all }, carrier: { value: carrier, to: all } }).catch(() => {});
  }

  /** Something is wrong: the payout stops, the arbiter the network draws gets the case. */
  async dispute(b: Pick<SimBuyer, 'agent'>, id: HashId, p: Plan, reason: string) {
    await b.agent.deals.fact(id, 'disputed', { reason }).catch(() => {});
    // without an arbiter — a settlement: nothing to the shop, delivery paid in full
    if (!b.agent.arbiterSeat(id)) return this.settle(b, id, 0, p.delivery);
    await disputeDeposit(b.agent, id).catch(() => {});
    await b.agent.openDispute(id, reason).catch(e => this.log(`dispute: ${(e as Error).message}`));
  }

  private async review(b: SimBuyer, id: HashId, p: Plan) {
    if (!b.agent.closure(id)) return;
    const text: Record<Story, [number, string]> = {
      happy: [this.r.int(4, 5), this.r.pick(['Fast delivery, exactly as described.', 'Great quality, would buy again.', 'Smooth purchase.'])],
      silent: [4, 'Arrived fine.'],
      wrong_item: [1, 'Sent the wrong item, had to open a dispute.'],
      lost: [3, 'Parcel got lost, but the refund was quick.'],
      settlement: [3, 'Box was damaged, agreed on a partial refund.'],
    };
    const [rating, t] = text[p.story];
    await b.agent.review({ agreement: id, role: 'seller', rating, text: t }).catch(() => {});
    if (p.story === 'lost') await b.agent.review({ agreement: id, role: 'carrier', rating: 1, text: 'Lost my parcel.' }).catch(() => {});
  }

  // ---------- purchases ----------
  private pickStory(): Story {
    const total = Object.values(this.mix).reduce((s, x) => s + x, 0);
    let k = this.r.int(1, total);
    for (const [s, w] of Object.entries(this.mix) as [Story, number][]) { k -= w; if (k <= 0) return s; }
    return 'happy';
  }

  /** One bot purchase: need → search → quotes → deal; from there the deal runs by itself, driven by events. */
  async shop(b: SimBuyer, story = this.pickStory()): Promise<HashId | null> {
    let need = this.r.pick(NEEDS);
    if (story === 'lost') need = this.r.pick(NEEDS.filter(n => n.big));
    // low on money — "payday"
    if (this.w.balance(b.agent.did) < 10_000_00) await this.w.topUp(b.agent.did, 50_000_00).catch(() => {});   // < ฿10,000 — another ฿50,000
    try {
      // like a person: looks through the results and takes what it likes (not necessarily the cheapest)
      const { hits } = await b.agent.searchEverywhere({ schema: need.schema, type: 'commerce.listing', filters: need.query(this.r), group: 'variant' });
      const options = this.r.picks(hits.filter(h => h.url && h.variants.length >= 1), 1, 4);
      const quantity = need.quantity(this.r);
      for (const hit of options) {
        try {
          // sold by weight — grams: from 300 g to 2 kg
          const byWeight = (hit.record.body as { sale_unit?: string }).sale_unit === 'weight';
          const pq = await quotePurchase(b.agent, { hit, variant: this.r.pick(hit.variants), quantity: byWeight ? this.r.int(3, 20) * 100 : quantity, zone: b.spec.zone, schema: need.schema, arbiters: b.arbiters });
          const r = await executePurchase(b.agent, pq, { address: b.spec.address, zone: b.spec.zone, chain: this.w.chain, policy: this.w.policy });
          if (!r.ok) continue;
          const id = r.agreementId as HashId;
          this.plans.set(id, { story, buyer: b, title: pq.summary.title, goods: pq.summary.goods_max.amount, delivery: pq.carrier?.price.amount ?? 0, meet: link => b.agent.answerMeeting(link, r => r.escrow === id) });
          this.log(`${b.spec.name} bought ${pq.summary.title} [${story}]`);
          return id;
        } catch { /* no delivery or out of stock — look at the next one */ }
      }
      this.log(`${b.spec.name} (${need.label}): nothing suitable with delivery`);
      return null;
    } catch (e) { this.log(`${b.spec.name} (${need.label}): ${(e as Error).message}`); return null; }
  }

  /** Life of the world: every buyer buys something from time to time. Once, an arbiter's accreditation is revoked. */
  async run(o: { purchases?: number; revokeArbiterAfter?: number } = {}) {
    this.running = true;
    let made = 0, revoked = false;
    this.home.run();
    void this.spheres.run();
    const loop = async (b: SimBuyer) => {
      await this.pause(0, this.calm > 1 ? 90 * this.calm : 8);   // a calm world starts calmly too
      while (this.running && (o.purchases === undefined || made < o.purchases)) {
        made++;
        await this.shop(b);
        if (!revoked && o.revokeArbiterAfter !== undefined && made >= o.revokeArbiterAfter) { revoked = true; void this.revokeArbiter(); }
        await this.pause(30 * this.calm, 90 * this.calm);   // one purchase per person every minute or minute and a half — slow enough to follow
      }
    };
    await Promise.all(this.w.buyers.map(loop));
  }

  /** The accreditor revokes the second arbiter's accreditation (complaints of bias) and seizes the stake. */
  async revokeArbiter() {
    const arb = this.w.arbiters[1];
    if (!arb) return;
    await this.w.accreditor.revoke(arb.a.did, 'Bias complaints upheld', new Date(), { slash: true });
    this.log(`accreditation revoked: ${arb.a.node.config().name}`);
  }

  stop() { this.running = false; this.home.stop(); this.spheres.stop(); for (const s of this.stops) s(); }
}
