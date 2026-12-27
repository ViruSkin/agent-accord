// Режиссёр мира: боты-покупатели с разными нуждами и сценарии, которые иногда идут не по плану.
// Магазины, курьеры и арбитры реагируют на события сети Accord и дел — сразу по подписке, с паузой,
// похожей на человеческую (паузы — темп сценария, а не проверка состояния по таймеру).
import { openDispute, HttpChannel, proximityPair, type Did, type HashId, type Json } from 'accord-core';
import type { DealEvent, PlanPublic } from '../../accord-chain/src/index.ts';
import { quotePurchase, executePurchase, disputeDeposit } from '../../accord-agent/examples/commerce/buy.ts';
import type { QueryTemplate } from '../../accord-agent/src/index.ts';
import type { SimWorld, SimBuyer } from './world.ts';
import { makeRand, type Rand } from './random.ts';

/** Как пойдёт сделка. */
export type Story =
  | 'happy'        // получил, всё хорошо, отзыв
  | 'silent'       // покупатель молчит — выплата сама по сроку после «доставлено»
  | 'wrong_item'   // пришло не то — спор, арбитр за покупателя
  | 'lost'         // курьер потерял посылку — спор, возмещение магазину от страховщика (если застрахована)
  | 'settlement';  // договорились: магазину часть, остальное покупателю

export interface DirectorOptions {
  /** Во сколько раз быстрее «человеческого» темпа (1 — паузы в секунды). */
  speed?: number;
  seed?: number;
  /** Доли сценариев. */
  mix?: Partial<Record<Story, number>>;
  log?: (s: string) => void;
}

/** Сценарий сделки и её суммы (в сети они скрыты — режиссёр помнит их по котировкам). */
interface Plan { story: Story; buyer: SimBuyer; title: string; goods: number; delivery: number }
/** Факт сделки из события сети. */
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
  private r: Rand;
  private speed: number;
  private mix: Record<Story, number>;
  private stops: (() => void)[] = [];
  private running = false;
  private closedListeners = new Set<(o: Director['outcomes'][number]) => void>();
  private log: (s: string) => void;

  constructor(readonly w: SimWorld, o: DirectorOptions = {}) {
    this.r = makeRand(o.seed ?? 7);
    this.speed = o.speed ?? 1;
    this.mix = { ...DEFAULT_MIX, ...o.mix };
    this.log = o.log ?? (() => {});
    this.wireShops(); this.wireCarriers(); this.wireArbiters(); this.wireBuyers();
  }

  /** Человеческая пауза: от min до max секунд, ускоренная. */
  private pause(min: number, max: number) { return Bun.sleep(Math.round(this.r.int(min * 1000, max * 1000) / this.speed)); }
  private plan(id: HashId) { return this.plans.get(id); }
  onClosed(fn: (o: Director['outcomes'][number]) => void) { this.closedListeners.add(fn); return () => this.closedListeners.delete(fn); }

  // ---------- магазины: собрать и передать, согласиться на мировую ----------
  private wireShops() {
    for (const s of this.w.shops) this.stops.push(s.node.onEscrow(e => {
      const f = factOf(e), p = this.plan(e.escrow as HashId);
      if (e.kind === 'opened' && p) void this.pause(2, 6).then(() => s.node.fact(e.escrow as HashId, 'handed_over').catch(() => {}));
      if (f?.event === 'settlement' && f.role === 'buyer' && p)
        void this.pause(2, 5).then(() => s.node.fact(e.escrow as HashId, 'settlement', f.data).catch(() => {}));
    }));
  }

  // ---------- курьеры: забрать и довезти (или потерять) ----------
  private wireCarriers() {
    for (const c of this.w.carriers) this.stops.push(c.node.onEscrow(e => {
      const f = factOf(e), p = this.plan(e.escrow as HashId);
      // у двери курьер вызывает телефон покупателя по ближнему каналу, покупатель подтверждает встречу (ADR 0026):
      // «доставлено» с его подписью — по нему выплата и по сроку, если покупатель промолчит
      if (f?.event === 'handed_over' && p && p.story !== 'lost')
        void this.pause(4, 10).then(() => this.deliver(c.node, e.escrow as HashId, p)).catch(e2 => this.log(`доставка: ${(e2 as Error).message}`));
      if (f?.event === 'settlement' && f.role === 'buyer' && p)
        void this.pause(2, 5).then(() => c.node.fact(e.escrow as HashId, 'settlement', f.data).catch(() => {}));
    }));
  }

  // ---------- арбитры: рассмотреть дело и решить ----------
  private wireArbiters() {
    for (const { a } of this.w.arbiters) this.stops.push(a.onCase(c => {
      if (c.status !== 'open' || !c.opened_by) return;
      const id = c.agreement as HashId, p = this.plan(id);
      const plan = ((a.node.deals().deal(id)?.agreement.offer.terms as { payment?: { plan?: PlanPublic } } | null)?.payment?.plan);
      if (!p || !plan) return;
      const insured = plan.payouts.some(x => x.from_deposit === 'insurer');
      void this.pause(5, 10).then(() => p.story === 'lost'
        ? a.rule(id, { amounts: { seller: 0, carrier: 0, ...(insured ? { indemnity: p.goods } : {}) }, forfeit: ['carrier'], reason: 'Parcel lost in transit: buyer refunded, carrier at fault' + (insured ? ', seller compensated by the insurer' : '') })
        : a.rule(id, { amounts: { seller: 0, carrier: p.delivery }, forfeit: ['seller'], reason: 'Wrong item delivered: buyer refunded for the goods, delivery paid' })).catch(e => this.log(`арбитр: ${(e as Error).message}`));
    }));
  }

  // ---------- покупатели: реакция на доставку и закрытие ----------
  private wireBuyers() {
    for (const b of this.w.buyers) this.stops.push(b.onDeals((e: DealEvent) => {
      const id = e.escrow as HashId, p = this.plan(id), f = factOf(e);
      if (!p || p.buyer !== b) return;
      if (f?.event === 'delivered') {
        if (p.story === 'happy') void this.pause(3, 8).then(() => b.agent.deals.fact(id, 'received').catch(() => {}));
        if (p.story === 'wrong_item') void this.pause(3, 6).then(() => this.dispute(b, id, p, 'Received the wrong item'));
        // повреждена упаковка: магазину 70%, доставке полностью
        if (p.story === 'settlement') void this.pause(3, 6).then(() => this.settle(b, id, Math.round(p.goods * 0.7), p.delivery));
      }
      if (f?.event === 'handed_over' && p.story === 'lost')
        void this.pause(10, 15).then(() => this.dispute(b, id, p, 'Parcel never arrived'));
      if (e.kind === 'closed' && !this.outcomes.some(o => o.id === id)) {
        const refunded = (e.change.closure as { refunded?: boolean } | null)?.refunded === true;
        const o = { id, story: p.story, state: refunded ? 'refunded' : 'settled', title: p.title };
        this.outcomes.push(o);
        for (const fn of this.closedListeners) fn(o);
        this.log(`закрыто [${p.story}] ${p.title}: ${o.state}`);
        void this.pause(2, 6).then(() => this.review(b, id, p));
      }
    }));
  }

  private async deliver(node: SimWorld['carriers'][number]['node'], id: HashId, p: Plan) {
    const [door, phone] = proximityPair();
    const [cosign] = await Promise.all([node.meet(id, door, { with: 'buyer' }), p.buyer.agent.answerMeeting(phone, r => r.escrow === id)]);
    await node.fact(id, 'delivered', { cosign: cosign as unknown as Json });
  }

  /** Мировая: суммы магазину и доставке скрыты в сети — открыты всем троим сторонам. */
  private settle(b: SimBuyer, id: HashId, seller: number, carrier: number) {
    const roles = b.agent.deals.agreement(id)!.offer.roles;
    const all = [roles.buyer, roles.seller, roles.carrier].filter((x): x is Did => !!x);
    return b.agent.deals.fact(id, 'settlement', {}, undefined, { seller: { value: seller, to: all }, carrier: { value: carrier, to: all } }).catch(() => {});
  }

  private async dispute(b: SimBuyer, id: HashId, p: Plan, reason: string) {
    const a = b.agent.deals.agreement(id);
    const arb = a?.offer.roles.arbiter, url = (a?.offer.terms as { arbiter_url?: string }).arbiter_url;
    await b.agent.deals.fact(id, 'disputed', { reason }).catch(() => {});
    // без арбитра — мировая: магазину ничего, доставке полностью
    if (!arb || !url) return this.settle(b, id, 0, p.delivery);
    await disputeDeposit(b.agent, id).catch(() => {});
    await openDispute(new HttpChannel(url), b.agent.keys, arb, id, reason).catch(e => this.log(`спор: ${(e as Error).message}`));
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

  // ---------- покупки ----------
  private pickStory(): Story {
    const total = Object.values(this.mix).reduce((s, x) => s + x, 0);
    let k = this.r.int(1, total);
    for (const [s, w] of Object.entries(this.mix) as [Story, number][]) { k -= w; if (k <= 0) return s; }
    return 'happy';
  }

  /** Одна покупка бота: нужда → поиск → котировки → сделка; дальше сделка живёт сама по событиям. */
  async shop(b: SimBuyer, story = this.pickStory()): Promise<HashId | null> {
    let need = this.r.pick(NEEDS);
    if (story === 'lost') need = this.r.pick(NEEDS.filter(n => n.big));
    // мало денег — «зарплата»
    if (this.w.balance(b.agent.did) < 10_000_00) await this.w.topUp(b.agent.did, 50_000_00).catch(() => {});   // < 10 000 ฿ — ещё 50 000 ฿
    try {
      // как человек: смотрит выдачу и берёт что понравилось (не обязательно самое дешёвое)
      const { hits } = await b.agent.searchEverywhere({ schema: need.schema, type: 'commerce.listing', filters: need.query(this.r), group: 'variant' });
      const options = this.r.picks(hits.filter(h => h.url && h.variants.length >= 1), 1, 4);
      const quantity = need.quantity(this.r);
      for (const hit of options) {
        try {
          // на развес — граммы: от 300 г до 2 кг
          const byWeight = (hit.record.body as { sale_unit?: string }).sale_unit === 'weight';
          const pq = await quotePurchase(b.agent, { hit, variant: this.r.pick(hit.variants), quantity: byWeight ? this.r.int(3, 20) * 100 : quantity, zone: b.spec.zone, schema: need.schema, arbiters: b.arbiters });
          const r = await executePurchase(b.agent, pq, { address: b.spec.address, zone: b.spec.zone, chain: this.w.chain, policy: this.w.policy });
          if (!r.ok) continue;
          const id = r.agreementId as HashId;
          this.plans.set(id, { story, buyer: b, title: pq.summary.title, goods: pq.summary.goods_max.amount, delivery: pq.carrier?.price.amount ?? 0 });
          this.log(`${b.spec.name} купил(а) ${pq.summary.title} [${story}]`);
          return id;
        } catch { /* нет доставки, кончился товар — смотрим следующий */ }
      }
      this.log(`${b.spec.name} (${need.label}): не нашлось подходящего с доставкой`);
      return null;
    } catch (e) { this.log(`${b.spec.name} (${need.label}): ${(e as Error).message}`); return null; }
  }

  /** Жизнь мира: каждый покупатель время от времени что-то покупает. Один раз — отзыв аккредитации арбитра. */
  async run(o: { purchases?: number; revokeArbiterAfter?: number } = {}) {
    this.running = true;
    let made = 0, revoked = false;
    const loop = async (b: SimBuyer) => {
      await this.pause(0, 8);
      while (this.running && (o.purchases === undefined || made < o.purchases)) {
        made++;
        await this.shop(b);
        if (!revoked && o.revokeArbiterAfter !== undefined && made >= o.revokeArbiterAfter) { revoked = true; void this.revokeArbiter(); }
        await this.pause(30, 90);   // покупка раз в одну-полторы минуты на человека — успеваешь следить
      }
    };
    await Promise.all(this.w.buyers.map(loop));
  }

  /** Аккредитор отзывает аккредитацию второго арбитра (жалобы на предвзятость) и изымает депозит. */
  async revokeArbiter() {
    const arb = this.w.arbiters[1];
    if (!arb) return;
    await this.w.accreditor.revoke(arb.a.did, 'Bias complaints upheld', new Date(), { slash: true });
    this.log(`аккредитация отозвана: ${arb.a.node.config().name}`);
  }

  stop() { this.running = false; for (const s of this.stops) s(); }
}
