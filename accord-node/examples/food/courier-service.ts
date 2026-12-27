// Пример узла курьера (ADR 0038, профиль food/v0): берёт составной заказ из нескольких кухонь. Подтверждает заказ
// фактом accepted, забирает пакеты (факт picked_k с хешем пакета) и вручает каждый пакет встречей с покупателем по
// ближнему каналу под этот пакет (delivered_k). Адрес видит только курьер.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seal, unseal, AccordError, replyTo, request, createEnvelope, HttpChannel, type Did, type Json, type HashId, type MessageHandler, type ProximityLink } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, MAX_KITCHENS, latePayout, foodPlan, samePlan, myRole, kitchensIn, kitchenRole, bagHash, ev,
  type Bag, type Geo, type Money, type CourierQuoteTerms, type FoodPayment, type FoodTiming } from './profile.ts';

export interface CourierOptions {
  chains: Did[];
  location: Geo; radius_m: number;
  /** Цена: за поездку и за каждую кухню по пути. */
  base: Money; per_pickup: Money;
  /** Сколько нужно от готовности до вручения. */
  ride_ms: number;
  /** Скидка покупателю, если к обещанному сроку ничего не вручено (ADR 0045). Нет — обещанного срока не принимаем. */
  late_fee?: Money;
  log?: (s: string) => void;
}
interface DealFile { kitchens: number; bags: (Bag | null)[]; tips?: Money[] }

export class Courier {
  /** На линии ли курьер (не на линии — не подтверждает, заказ не состоится). */
  online = true;
  constructor(readonly node: Node, readonly opts: CourierOptions) { mkdirSync(this.dDir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dDir() { return join(this.node.dir, 'courier'); }
  private dealFile(id: string): DealFile | null { const p = join(this.dDir, `${id.replace(':', '-')}.json`); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as DealFile : null; }
  private saveDeal(id: string, d: DealFile) { writeFileSync(join(this.dDir, `${id.replace(':', '-')}.json`), JSON.stringify(d, null, 2) + '\n'); }
  price(pickups: number): Money { return { amount: this.opts.base.amount + pickups * this.opts.per_pickup.amount, currency: this.opts.base.currency }; }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const n = Number(((req.body ?? {}) as { pickups?: unknown }).pickups);
        if (!Number.isSafeInteger(n) || n < 1 || n > MAX_KITCHENS) throw new AccordError('bad_request', `{ pickups 1..${MAX_KITCHENS} }`);
        const terms: CourierQuoteTerms = { pickups: n, price: await seal(this.price(n) as unknown as Json, [req.from, this.did]) as unknown as Json,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo(), ride_ms: this.opts.ride_ms,
          ...(this.opts.late_fee ? { late_fee: await seal(this.opts.late_fee as unknown as Json, [req.from, this.did]) as unknown as Json } : {}) };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        const roles = myRole(offer.roles, this.did);
        if (roles.length !== 1 || roles[0] !== 'courier') throw new AccordError('forbidden', 'мы в заказе только курьер');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'в предложении нет нашей котировки');
        const qt = q.terms as unknown as CourierQuoteTerms;
        const t = offer.terms as Record<string, Json>;
        const p = t.payment as unknown as FoodPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'оплата — через доверенную сеть Accord');
        const timing = t.timing as unknown as FoodTiming, k = kitchensIn(offer.roles);
        if (k !== qt.pickups) throw new AccordError('forbidden', 'кухонь не столько, сколько в котировке');
        if (!timing || timing.deliver_ms - timing.ready_ms < this.opts.ride_ms) throw new AccordError('forbidden', 'не успеем довезти к сроку');
        if (timing.promise_ms !== undefined && (!this.opts.late_fee || timing.promise_ms - timing.ready_ms < this.opts.ride_ms || timing.promise_ms > timing.deliver_ms)) throw new AccordError('forbidden', 'к такому сроку не обещаем');
        if (!samePlan(p.plan, foodPlan(k, timing))) throw new AccordError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
        if (p.keys?.courier !== qt.deal_key || JSON.stringify(p.pay_to?.courier) !== JSON.stringify(qt.pay_to)) throw new AccordError('forbidden', 'ключи и адреса — из котировки');
        const urls = t.kitchen_urls as Record<string, string> | undefined;
        if (!urls || Array.from({ length: k }, (_, i) => kitchenRole(i)).some(r => typeof urls[r] !== 'string')) throw new AccordError('forbidden', 'нужны адреса всех кухонь');
        if (!await unseal(t.drop as never, this.node.keys).catch(() => null)) throw new AccordError('forbidden', 'нет адреса доставки');
      },
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        if (!d || d.agreement.offer.roles.courier !== this.did) return;
        const offer = d.agreement.offer, k = kitchensIn(offer.roles);
        if (e.kind === 'line' && e.line?.payout === k && e.line.opening?.recipient.owner === this.node.payTo().owner) {
          const q = offer.quotes.find(x => x.issuer === this.did)!;
          const price = await unseal((q.terms as unknown as CourierQuoteTerms).price as never, this.node.keys) as unknown as Money;
          if (e.line.opening.cap !== price.amount) { this.opts.log?.(`заказ ${e.escrow}: сумма не та — не берём`); return; }
          this.saveDeal(e.escrow, { kitchens: k, bags: Array(k).fill(null) });
          // обещали срок — сначала залог скидки покупателю, потом подтверждение
          if ((offer.terms as unknown as { timing: FoodTiming }).timing.promise_ms && this.opts.late_fee) {
            const p = (offer.terms as unknown as { payment: FoodPayment }).payment;
            const r = await this.node.deposit(e.escrow as HashId, 'courier', p.currency, [{ payout: latePayout(k), cap: this.opts.late_fee.amount, to: p.pay_to.buyer! }]).catch(err => ({ ok: false, error: (err as Error).message }));
            if (!r.ok) { this.opts.log?.(`заказ ${e.escrow}: залог скидки не внесён — не подтверждаем`); return; }
          }
          if (!this.online) { this.opts.log?.(`заказ ${e.escrow}: не на линии — не подтверждаем`); return; }
          const r = await this.node.fact(e.escrow as HashId, 'accepted', {}, 'courier');
          this.opts.log?.(r.ok ? `заказ ${e.escrow}: взяли` : `не взяли: ${r.error}`);
        }
      },
    };
  }

  /** Забрать пакет кухни k: пакет — от кухни этой сделки, на эту часть; хеш пакета — в факт picked_k. */
  async pickUp(id: HashId, k: number) {
    const d = this.node.deals().deal(id);
    const f = this.dealFile(id);
    if (!d || !f) throw new Error('нет такого заказа');
    const offer = d.agreement.offer, role = kitchenRole(k), url = (offer.terms as { kitchen_urls: Record<string, string> }).kitchen_urls[role]!;
    const res = await request(new HttpChannel(url), this.node.keys, createEnvelope(this.node.keys, { to: offer.roles[role]!, type: 'food.bag', body: { agreement: id } }), 'food.bag');
    const bag = (res.body as unknown as { bag: Bag }).bag;
    if (bag.part !== k || bag.kitchen !== offer.roles[role]) throw new Error('пакет не той кухни');
    const r = await this.node.fact(id, ev('picked', k), { about: bagHash(bag) }, 'courier');
    if (r.ok) { f.bags[k] = bag; this.saveDeal(id, f); }
    return r;
  }
  /** Вручить пакет k: встреча с покупателем по ближнему каналу под этот пакет, подтверждение — в факт delivered_k. */
  async deliver(id: HashId, k: number, link: ProximityLink) {
    const bag = this.dealFile(id)?.bags[k];
    if (!bag) throw new Error('этот пакет не забран');
    const cosign = await this.node.meet(id, link, { with: 'buyer', role: 'courier', about: bagHash(bag) });
    return this.node.fact(id, ev('delivered', k), { about: bagHash(bag), cosign: cosign as unknown as Json }, 'courier');
  }
  tips(id: HashId): Money[] { return this.dealFile(id)?.tips ?? []; }
  /** Сообщение food.bags: покупатель этой сделки смотрит пакеты, прежде чем подтвердить вручение. */
  handlers(): Record<string, MessageHandler> {
    return {
      // чаевые: покупатель перевёл их на наш адрес из заказа и сообщает, за какой заказ
      'food.tip': async env => {
        const b = (env.body ?? {}) as { agreement?: unknown; amount?: Money };
        const id = String(b.agreement ?? '') as HashId;
        const d = this.node.deals().deal(id), f = this.dealFile(id);
        if (!d || d.agreement.offer.roles.buyer !== env.from || !f || !b.amount || !Number.isSafeInteger(b.amount.amount)) throw new AccordError('forbidden', 'это не ваш заказ');
        this.saveDeal(id, { ...f, tips: [...(f.tips ?? []), b.amount] });
        this.opts.log?.(`чаевые по ${id}: ${b.amount.amount}`);
        return replyTo(this.node.keys, env, { type: 'food.tip', body: { thanks: true } });
      },
      'food.bags': async env => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        const d = this.node.deals().deal(id);
        if (!d || d.agreement.offer.roles.buyer !== env.from) throw new AccordError('forbidden', 'это не ваш заказ');
        return replyTo(this.node.keys, env, { type: 'food.bags', body: { bags: (this.dealFile(id)?.bags ?? []) as unknown as Json } });
      },
    };
  }
}

/** Опубликовать курьера в каталоге: где работает. */
export async function publishCourier(c: Courier, indexer: Did, name: string) {
  await c.node.publish(indexer, 'meals', 'meals.courier', { name, location: c.opts.location, radius_m: c.opts.radius_m, base: c.opts.base } as unknown as Json);
}
