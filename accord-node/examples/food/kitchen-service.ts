// Example of a kitchen node (ADR 0038, profile food/v0): a restaurant, a cafe, a dark kitchen. A quote by menu items with
// a food license in the passport; acceptance only by the profile's plan; the order is confirmed with the fact accepted, and the kitchen starts
// cooking only when ALL sides of the composite order have confirmed (a network event, not polling). The sealed bag
// is given only to this deal's courier.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { seal, unseal, AccordError, replyTo, selectDisclosures, toB64u, type Did, type Json, type HashId, type MessageHandler, type TrustView, type ArbiterFeeCap, writeJson, withoutSeat } from 'accord-core';
import { sameJson } from 'accord-core';
import { seatOf, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, FOOD_LICENSE, foodPlan, samePlan, checkArbiter, arbiterPayout, DEFAULT_CLAIM_MS, DEFAULT_FEE_CAP, myRole, kitchensIn, bagHash,
  type Bag, type Cuisine, type Geo, type Item, type Money, type KitchenQuoteTerms, type KitchenPrice, type FoodPayment, type FoodTiming } from './profile.ts';

export interface Dish { code: string; title: string; cuisine: Cuisine; price: Money; veg: boolean }
export interface KitchenOptions {
  chains: Did[];
  /** Accept orders by power of attorney (ADR 0096): whose passports we trust. */
  trust?: () => TrustView;
  /** Arbiters we trust with a dispute (ADR 0158); without them the order goes without one. claim_ms — how long we wait for the buyer's objections. */
  arbiters?: Did[]; arbiter_fee_cap?: ArbiterFeeCap; claim_ms?: number;
  menu: Dish[];
  location: Geo;
  /** How long it takes to cook an order. */
  cook_ms: number;
  log?: (s: string) => void;
}
/** What the kitchen keeps about an order: its role and part number, items, total, whether cooking has started, the bag. */
interface DealFile { role: string; part: number; items: Item[]; total: number; started: boolean; bag?: Bag; handed?: boolean }

export class Kitchen {
  /** Whether the kitchen takes orders now (closed, out of ingredients — does not confirm, and the composite order does not happen). */
  open = true;
  private readonly startListeners: ((id: HashId) => void)[] = [];
  constructor(readonly node: Node, readonly opts: KitchenOptions) { mkdirSync(this.dDir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dDir() { return join(this.node.dir, 'food'); }
  private dealFile(id: string): DealFile | null { const p = join(this.dDir, `${id.replace(':', '-')}.json`); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as DealFile : null; }
  private saveDeal(id: string, d: DealFile) { writeJson(join(this.dDir, `${id.replace(':', '-')}.json`), d); }
  /** Cooking has started (everyone confirmed). */
  cooking(id: HashId): boolean { return this.dealFile(id)?.started ?? false; }
  onStart(fn: (id: HashId) => void) { this.startListeners.push(fn); }

  private credential() {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new AccordError('internal', 'the kitchen has no passport');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization', FOOD_LICENSE]) };
  }

  behavior(): DealBehavior {
    return {
      ...(this.opts.trust ? { powers: this.node.powerCheck(this.opts.trust) } : {}),
      quote: async req => {
        const items = ((req.body ?? {}) as { items?: unknown }).items;
        if (!Array.isArray(items) || !items.length || items.length > 20) throw new AccordError('bad_request', '{ items: [{ code, qty }] }');
        const lines: KitchenPrice['lines'] = [];
        for (const x of items as Item[]) {
          const d = this.opts.menu.find(m => m.code === x?.code);
          if (!d) throw new AccordError('not_found', `not on the menu: ${String(x?.code)}`);
          if (!Number.isSafeInteger(x.qty) || x.qty < 1 || x.qty > 50) throw new AccordError('bad_request', 'qty 1..50');
          lines.push({ code: d.code, qty: x.qty, each: d.price });
        }
        const price: KitchenPrice = { lines, total: { amount: lines.reduce((s, l) => s + l.each.amount * l.qty, 0), currency: lines[0]!.each.currency } };
        const terms: KitchenQuoteTerms = { items: lines.map(l => ({ code: l.code, qty: l.qty })), price: await seal(price as unknown as Json, [req.from, this.did]) as unknown as Json,
          cook_ms: this.opts.cook_ms, credential: this.credential(), location: this.opts.location, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo(),
          ...(this.opts.arbiters?.length ? { arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, claim_ms: this.opts.claim_ms ?? DEFAULT_CLAIM_MS } : {}) };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        const roles = myRole(offer.roles, this.did);
        if (roles.length !== 1 || !/^kitchen_\d+$/.test(roles[0]!)) throw new AccordError('forbidden', 'we are only one kitchen in an order');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'our quote is not in the offer');
        const qt = q.terms as unknown as KitchenQuoteTerms;
        const t = offer.terms as Record<string, Json>;
        const p = t.payment as unknown as FoodPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'payment must go through a trusted Accord network');
        const timing = t.timing as unknown as FoodTiming;
        if (!timing || timing.ready_ms - timing.accept_ms < qt.cook_ms) throw new AccordError('forbidden', 'we cannot cook in time');
        const price = await unseal(qt.price as never, this.node.keys) as unknown as KitchenPrice;
        if (p.currency !== price.total.currency) throw new AccordError('forbidden', 'the payment must be in the currency of the price');
        let seat;
        try { seat = checkArbiter(offer, this.opts.arbiters ?? [], this.opts.claim_ms ?? DEFAULT_CLAIM_MS); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
        if (!samePlan(seat ? withoutSeat(p.plan) : p.plan, foodPlan(kitchensIn(offer.roles), timing, !!seat))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
        if (p.keys?.[roles[0]!] !== qt.deal_key || !sameJson(p.pay_to?.[roles[0]!], qt.pay_to)) throw new AccordError('forbidden', 'keys and addresses must be from the quote');
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        if (!d) return;
        const offer = d.agreement.offer;
        const q = offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        const role = myRole(offer.roles, this.did)[0]!, part = Number(role.slice('kitchen_'.length)) - 1;
        if (e.kind === 'line' && e.line?.payout === part && e.line.opening && this.node.paysUs(e.line.opening.recipient.owner)) {
          const price = await unseal((q.terms as unknown as KitchenQuoteTerms).price as never, this.node.keys) as unknown as KitchenPrice;
          if (e.line.opening.cap !== price.total.amount) { this.opts.log?.(`order ${e.escrow}: wrong amount — not confirming`); return; }
          if (!this.dealFile(e.escrow)) this.saveDeal(e.escrow, { role, part, items: (q.terms as unknown as KitchenQuoteTerms).items, total: price.total.amount, started: false });
          if (!this.open) { this.opts.log?.(`order ${e.escrow}: the kitchen is closed — not confirming`); return; }
          const seat = seatOf(offer), fee = arbiterPayout(kitchensIn(offer.roles), (offer.terms as unknown as { timing: FoodTiming }).timing);
          if (seat && !this.node.hasFact(e.escrow, 'accepted', role) && !this.node.hasLine(e.escrow, fee, role)) {   // the loser of a dispute pays the arbiter
            const r = await this.node.deposit(e.escrow as HashId, role, seat.fee.currency, [{ payout: fee, cap: seat.fee.amount, to: seat.pay_to }]).catch(err => ({ ok: false, error: (err as Error).message }));
            if (!r.ok) { this.opts.log?.(`order ${e.escrow}: the arbiter's fee is not deposited — not confirming`); return; }
          }
          if (this.node.hasFact(e.escrow, 'accepted', role)) return;
          const r = await this.node.fact(e.escrow as HashId, 'accepted', {}, role);
          this.opts.log?.(r.ok ? `order ${e.escrow}: confirmed, waiting for the others` : `not confirmed: ${r.error}`);
        }
        if (e.kind === 'fact') this.maybeStart(e.escrow as HashId, offer.roles);
      },
    };
  }
  /** All sides confirmed — the order is on, start cooking. Before that not a single ingredient is used. */
  private maybeStart(id: HashId, roles: Record<string, Did>) {
    const f = this.dealFile(id);
    if (!f || f.started) return;
    const facts = this.node.party?.deal(id)?.facts ?? [];
    const need = Object.keys(roles).filter(r => r !== 'buyer');
    if (!need.every(r => facts.some(x => x.event === 'accepted' && x.role === r))) return;
    this.saveDeal(id, { ...f, started: true });
    this.opts.log?.(`order ${id}: everyone confirmed — cooking`);
    for (const fn of this.startListeners) fn(id);
  }
  /** Ready: the sealed bag waits for the courier. */
  ready(id: HashId): Bag {
    const f = this.dealFile(id);
    if (!f?.started) throw new Error('the order is not confirmed by everyone — not cooking');
    const bag: Bag = { part: f.part, kitchen: this.did, items: f.items, seal: toB64u(crypto.getRandomValues(new Uint8Array(8))), at: new Date().toISOString() };
    this.saveDeal(id, { ...f, bag });
    return bag;
  }
  /** Message food.bag: this deal's courier picks up the ready bag. */
  handlers(): Record<string, MessageHandler> {
    return {
      'food.bag': async env => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        const d = this.node.deals().deal(id);
        if (!d || d.agreement.offer.roles.courier !== env.from) throw new AccordError('forbidden', 'this is not your order');
        const f = this.dealFile(id);
        if (!f?.bag) throw new AccordError('conflict', 'not ready yet');
        this.saveDeal(id, { ...f, handed: true });
        return replyTo(this.node.keys, env, { type: 'food.bag', body: { bag: f.bag as unknown as Json, hash: bagHash(f.bag) } });
      },
    };
  }
}

/** Publish the kitchen's profile and menu in the food indexer's catalog (schema meals). */
export async function publishMenu(k: Kitchen, indexer: Did, card: { name: string; cuisine: Cuisine; description?: string }) {
  await k.node.publish(indexer, 'meals', 'meals.kitchen', { ...card, location: k.opts.location } as unknown as Json);
  for (const d of k.opts.menu) await k.node.publish(indexer, 'meals', 'meals.dish', { ...d, location: k.opts.location } as unknown as Json);
}
