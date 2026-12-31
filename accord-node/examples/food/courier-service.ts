// Example of a courier node (ADR 0038, profile food/v0): takes a composite order from several kitchens. Confirms the order
// with the fact accepted, picks up the bags (the fact picked_k with the bag hash) and hands over each bag by a meeting with the buyer over
// the near channel under this bag (delivered_k). Only the courier sees the address.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { seal, unseal, AccordError, replyTo, request, createEnvelope, type Did, type Json, type HashId, type MessageHandler, type ProximityLink, type TrustView, type ArbiterFeeCap, writeJson, withoutSeat } from 'accord-core';
import { sameJson } from 'accord-core';
import { seatOf, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, MAX_KITCHENS, latePayout, foodPlan, samePlan, checkArbiter, arbiterPayout, DEFAULT_CLAIM_MS, DEFAULT_FEE_CAP, myRole, kitchensIn, kitchenRole, bagHash, ev,
  type Bag, type Geo, type Money, type CourierQuoteTerms, type FoodPayment, type FoodTiming } from './profile.ts';

export interface CourierOptions {
  chains: Did[];
  /** Accept orders by power of attorney (ADR 0096): whose passports we trust. */
  trust?: () => TrustView;
  /** Arbiters we trust with a dispute (ADR 0158); without them the order goes without one. claim_ms — how long we wait for the buyer's objections. */
  arbiters?: Did[]; arbiter_fee_cap?: ArbiterFeeCap; claim_ms?: number;
  location: Geo; radius_m: number;
  /** Price: per ride and per kitchen on the way. */
  base: Money; per_pickup: Money;
  /** How long is needed from ready to handover. */
  ride_ms: number;
  /** Discount to the buyer if nothing is handed over by the promised time (ADR 0045). Absent — we do not accept a promised time. */
  late_fee?: Money;
  log?: (s: string) => void;
}
interface DealFile { kitchens: number; bags: (Bag | null)[]; tips?: Money[] }

export class Courier {
  /** Whether the courier is on duty (off duty — does not confirm, the order does not happen). */
  online = true;
  constructor(readonly node: Node, readonly opts: CourierOptions) { mkdirSync(this.dDir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dDir() { return join(this.node.dir, 'courier'); }
  private dealFile(id: string): DealFile | null { const p = join(this.dDir, `${id.replace(':', '-')}.json`); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as DealFile : null; }
  private saveDeal(id: string, d: DealFile) { writeJson(join(this.dDir, `${id.replace(':', '-')}.json`), d); }
  price(pickups: number): Money { return { amount: this.opts.base.amount + pickups * this.opts.per_pickup.amount, currency: this.opts.base.currency }; }

  behavior(): DealBehavior {
    return {
      ...(this.opts.trust ? { powers: this.node.powerCheck(this.opts.trust) } : {}),
      quote: async req => {
        const n = Number(((req.body ?? {}) as { pickups?: unknown }).pickups);
        if (!Number.isSafeInteger(n) || n < 1 || n > MAX_KITCHENS) throw new AccordError('bad_request', `{ pickups 1..${MAX_KITCHENS} }`);
        const terms: CourierQuoteTerms = { pickups: n, price: await seal(this.price(n) as unknown as Json, [req.from, this.did]) as unknown as Json,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo(),
          ...(this.opts.arbiters?.length ? { arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, claim_ms: this.opts.claim_ms ?? DEFAULT_CLAIM_MS } : {}), ride_ms: this.opts.ride_ms,
          ...(this.opts.late_fee ? { late_fee: await seal(this.opts.late_fee as unknown as Json, [req.from, this.did]) as unknown as Json } : {}) };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        const roles = myRole(offer.roles, this.did);
        if (roles.length !== 1 || roles[0] !== 'courier') throw new AccordError('forbidden', 'we are only the courier in an order');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'our quote is not in the offer');
        const qt = q.terms as unknown as CourierQuoteTerms;
        const t = offer.terms as Record<string, Json>;
        const p = t.payment as unknown as FoodPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'payment must go through a trusted Accord network');
        const timing = t.timing as unknown as FoodTiming, k = kitchensIn(offer.roles);
        if (k !== qt.pickups) throw new AccordError('forbidden', 'the number of kitchens differs from the quote');
        if (!timing || timing.deliver_ms - timing.ready_ms < this.opts.ride_ms) throw new AccordError('forbidden', 'we cannot deliver in time');
        if (timing.promise_ms !== undefined && (!this.opts.late_fee || timing.promise_ms - timing.ready_ms < this.opts.ride_ms || timing.promise_ms > timing.deliver_ms)) throw new AccordError('forbidden', 'we do not promise this time');
        const price = await unseal(qt.price as never, this.node.keys) as unknown as Money;
        if (p.currency !== price.currency) throw new AccordError('forbidden', 'the payment must be in the currency of the price');
        let seat;
        try { seat = checkArbiter(offer, this.opts.arbiters ?? [], this.opts.claim_ms ?? DEFAULT_CLAIM_MS); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
        if (!samePlan(seat ? withoutSeat(p.plan) : p.plan, foodPlan(k, timing, !!seat))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
        if (p.keys?.courier !== qt.deal_key || !sameJson(p.pay_to?.courier, qt.pay_to)) throw new AccordError('forbidden', 'keys and addresses must be from the quote');
        const urls = t.kitchen_urls as Record<string, string> | undefined;
        if (!urls || Array.from({ length: k }, (_, i) => kitchenRole(i)).some(r => typeof urls[r] !== 'string')) throw new AccordError('forbidden', 'addresses of all kitchens are required');
        if (!await unseal(t.drop as never, this.node.keys).catch(() => null)) throw new AccordError('forbidden', 'no delivery address');
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        if (!d || d.agreement.offer.roles.courier !== this.did) return;
        const offer = d.agreement.offer, k = kitchensIn(offer.roles);
        if (e.kind === 'line' && e.line?.payout === k && e.line.opening && this.node.paysUs(e.line.opening.recipient.owner)) {
          const q = offer.quotes.find(x => x.issuer === this.did)!;
          const price = await unseal((q.terms as unknown as CourierQuoteTerms).price as never, this.node.keys) as unknown as Money;
          if (e.line.opening.cap !== price.amount) { this.opts.log?.(`order ${e.escrow}: wrong amount — not taking it`); return; }
          if (!this.dealFile(e.escrow)) this.saveDeal(e.escrow, { kitchens: k, bags: Array(k).fill(null) });
          // a time was promised — first the discount deposit for the buyer, then the confirmation
          if ((offer.terms as unknown as { timing: FoodTiming }).timing.promise_ms && this.opts.late_fee && !this.node.hasLine(e.escrow, latePayout(k), 'courier')) {
            const p = (offer.terms as unknown as { payment: FoodPayment }).payment;
            const r = await this.node.deposit(e.escrow as HashId, 'courier', p.currency, [{ payout: latePayout(k), cap: this.opts.late_fee.amount, to: p.pay_to.buyer! }]).catch(err => ({ ok: false, error: (err as Error).message }));
            if (!r.ok) { this.opts.log?.(`order ${e.escrow}: discount deposit not made — not confirming`); return; }
          }
          const seat = seatOf(offer), fee = arbiterPayout(kitchensIn(offer.roles), (offer.terms as unknown as { timing: FoodTiming }).timing);
          if (seat && !this.node.hasFact(e.escrow, 'accepted', 'courier') && !this.node.hasLine(e.escrow, fee, 'courier')) {   // the loser of a dispute pays the arbiter
            const r = await this.node.deposit(e.escrow as HashId, 'courier', seat.fee.currency, [{ payout: fee, cap: seat.fee.amount, to: seat.pay_to }]).catch(err => ({ ok: false, error: (err as Error).message }));
            if (!r.ok) { this.opts.log?.(`order ${e.escrow}: the arbiter's fee is not deposited — not confirming`); return; }
          }
          if (this.node.hasFact(e.escrow, 'accepted', 'courier')) return;
          if (!this.online) { this.opts.log?.(`order ${e.escrow}: off duty — not confirming`); return; }
          const r = await this.node.fact(e.escrow as HashId, 'accepted', {}, 'courier');
          this.opts.log?.(r.ok ? `order ${e.escrow}: taken` : `not taken: ${r.error}`);
        }
      },
    };
  }

  /** Pick up the bag of kitchen k: the bag comes from this deal's kitchen, for this part; the bag hash goes into the fact picked_k. */
  async pickUp(id: HashId, k: number) {
    const d = this.node.deals().deal(id);
    const f = this.dealFile(id);
    if (!d || !f) throw new Error('no such order');
    const offer = d.agreement.offer, role = kitchenRole(k), url = (offer.terms as { kitchen_urls: Record<string, string> }).kitchen_urls[role]!;
    const res = await request(this.node.reach(offer.roles[role]!, url, id), this.node.keys, createEnvelope(this.node.keys, { to: offer.roles[role]!, type: 'food.bag', body: { agreement: id } }), 'food.bag');
    const bag = (res.body as unknown as { bag: Bag }).bag;
    if (bag.part !== k || bag.kitchen !== offer.roles[role]) throw new Error('the bag is from another kitchen');
    const r = await this.node.fact(id, ev('picked', k), { about: bagHash(bag) }, 'courier');
    if (r.ok) { f.bags[k] = bag; this.saveDeal(id, f); }
    return r;
  }
  /** Hand over bag k: a meeting with the buyer over the near channel under this bag, the proof goes into the fact delivered_k. */
  async deliver(id: HashId, k: number, link: ProximityLink) {
    const bag = this.dealFile(id)?.bags[k];
    if (!bag) throw new Error('this bag was not picked up');
    const cosign = await this.node.meet(id, link, { with: 'buyer', role: 'courier', about: bagHash(bag) });
    return this.node.fact(id, ev('delivered', k), { about: bagHash(bag), cosign: cosign as unknown as Json }, 'courier');
  }
  tips(id: HashId): Money[] { return this.dealFile(id)?.tips ?? []; }
  /** Message food.bags: the buyer of this deal looks at the bags before confirming the handover. */
  handlers(): Record<string, MessageHandler> {
    return {
      // tip: the buyer transferred it to our address from the order and says which order it is for
      'food.tip': async env => {
        const b = (env.body ?? {}) as { agreement?: unknown; amount?: Money };
        const id = String(b.agreement ?? '') as HashId;
        const d = this.node.deals().deal(id), f = this.dealFile(id);
        if (!d || d.agreement.offer.roles.buyer !== env.from || !f || !b.amount || !Number.isSafeInteger(b.amount.amount)) throw new AccordError('forbidden', 'this is not your order');
        this.saveDeal(id, { ...f, tips: [...(f.tips ?? []), b.amount] });
        this.opts.log?.(`tip for ${id}: ${b.amount.amount}`);
        return replyTo(this.node.keys, env, { type: 'food.tip', body: { thanks: true } });
      },
      'food.bags': async env => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        const d = this.node.deals().deal(id);
        if (!d || d.agreement.offer.roles.buyer !== env.from) throw new AccordError('forbidden', 'this is not your order');
        return replyTo(this.node.keys, env, { type: 'food.bags', body: { bags: (this.dealFile(id)?.bags ?? []) as unknown as Json } });
      },
    };
  }
}

/** Publish the courier in the catalog: where they work. */
export async function publishCourier(c: Courier, indexer: Did, name: string) {
  await c.node.publish(indexer, 'meals', 'meals.courier', { name, location: c.opts.location, radius_m: c.opts.radius_m, base: c.opts.base } as unknown as Json);
}
