// Пример узла кухни (ADR 0038, профиль food/v0): ресторан, кафе, тёмная кухня. Котировка по позициям меню с
// санитарным допуском в паспорте; согласие только по плану профиля; заказ подтверждается фактом accepted, а готовить
// кухня начинает, только когда подтвердили ВСЕ стороны составного заказа (событие сети, не опрос). Пакет с пломбой
// отдаётся только курьеру этой сделки.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seal, unseal, AccordError, replyTo, selectDisclosures, toB64u, type Did, type Json, type HashId, type MessageHandler } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, FOOD_LICENSE, foodPlan, samePlan, myRole, kitchensIn, bagHash,
  type Bag, type Cuisine, type Geo, type Item, type Money, type KitchenQuoteTerms, type KitchenPrice, type FoodPayment, type FoodTiming } from './profile.ts';

export interface Dish { code: string; title: string; cuisine: Cuisine; price: Money; veg: boolean }
export interface KitchenOptions {
  chains: Did[];
  menu: Dish[];
  location: Geo;
  /** Сколько готовить заказ. */
  cook_ms: number;
  log?: (s: string) => void;
}
/** Что кухня хранит о заказе: её роль и номер части, позиции, итог, началось ли приготовление, пакет. */
interface DealFile { role: string; part: number; items: Item[]; total: number; started: boolean; bag?: Bag; handed?: boolean }

export class Kitchen {
  /** Принимает ли кухня заказы сейчас (закрыта, нет продуктов — не подтверждает, и составной заказ не состоится). */
  open = true;
  private readonly startListeners: ((id: HashId) => void)[] = [];
  constructor(readonly node: Node, readonly opts: KitchenOptions) { mkdirSync(this.dDir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dDir() { return join(this.node.dir, 'food'); }
  private dealFile(id: string): DealFile | null { const p = join(this.dDir, `${id.replace(':', '-')}.json`); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as DealFile : null; }
  private saveDeal(id: string, d: DealFile) { writeFileSync(join(this.dDir, `${id.replace(':', '-')}.json`), JSON.stringify(d, null, 2) + '\n'); }
  /** Готовить начали (все подтвердили). */
  cooking(id: HashId): boolean { return this.dealFile(id)?.started ?? false; }
  onStart(fn: (id: HashId) => void) { this.startListeners.push(fn); }

  private credential() {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new AccordError('internal', 'у кухни нет паспорта');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization', FOOD_LICENSE]) };
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const items = ((req.body ?? {}) as { items?: unknown }).items;
        if (!Array.isArray(items) || !items.length || items.length > 20) throw new AccordError('bad_request', '{ items: [{ code, qty }] }');
        const lines: KitchenPrice['lines'] = [];
        for (const x of items as Item[]) {
          const d = this.opts.menu.find(m => m.code === x?.code);
          if (!d) throw new AccordError('not_found', `нет в меню: ${String(x?.code)}`);
          if (!Number.isSafeInteger(x.qty) || x.qty < 1 || x.qty > 50) throw new AccordError('bad_request', 'qty 1..50');
          lines.push({ code: d.code, qty: x.qty, each: d.price });
        }
        const price: KitchenPrice = { lines, total: { amount: lines.reduce((s, l) => s + l.each.amount * l.qty, 0), currency: lines[0]!.each.currency } };
        const terms: KitchenQuoteTerms = { items: lines.map(l => ({ code: l.code, qty: l.qty })), price: await seal(price as unknown as Json, [req.from, this.did]) as unknown as Json,
          cook_ms: this.opts.cook_ms, credential: this.credential(), location: this.opts.location, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        const roles = myRole(offer.roles, this.did);
        if (roles.length !== 1 || !/^kitchen_\d+$/.test(roles[0]!)) throw new AccordError('forbidden', 'мы в заказе только одна кухня');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'в предложении нет нашей котировки');
        const qt = q.terms as unknown as KitchenQuoteTerms;
        const t = offer.terms as Record<string, Json>;
        const p = t.payment as unknown as FoodPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'оплата — через доверенную сеть Accord');
        const timing = t.timing as unknown as FoodTiming;
        if (!timing || timing.ready_ms - timing.accept_ms < qt.cook_ms) throw new AccordError('forbidden', 'не успеем приготовить к сроку');
        if (!samePlan(p.plan, foodPlan(kitchensIn(offer.roles), timing))) throw new AccordError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
        if (p.keys?.[roles[0]!] !== qt.deal_key || JSON.stringify(p.pay_to?.[roles[0]!]) !== JSON.stringify(qt.pay_to)) throw new AccordError('forbidden', 'ключи и адреса — из котировки');
      },
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        if (!d) return;
        const offer = d.agreement.offer;
        const q = offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        const role = myRole(offer.roles, this.did)[0]!, part = Number(role.slice('kitchen_'.length)) - 1;
        if (e.kind === 'line' && e.line?.payout === part && e.line.opening?.recipient.owner === this.node.payTo().owner) {
          const price = await unseal((q.terms as unknown as KitchenQuoteTerms).price as never, this.node.keys) as unknown as KitchenPrice;
          if (e.line.opening.cap !== price.total.amount) { this.opts.log?.(`заказ ${e.escrow}: сумма не та — не подтверждаем`); return; }
          this.saveDeal(e.escrow, { role, part, items: (q.terms as unknown as KitchenQuoteTerms).items, total: price.total.amount, started: false });
          if (!this.open) { this.opts.log?.(`заказ ${e.escrow}: кухня закрыта — не подтверждаем`); return; }
          const r = await this.node.fact(e.escrow as HashId, 'accepted', {}, role);
          this.opts.log?.(r.ok ? `заказ ${e.escrow}: подтвердили, ждём остальных` : `не подтвердили: ${r.error}`);
        }
        if (e.kind === 'fact') this.maybeStart(e.escrow as HashId, offer.roles);
      },
    };
  }
  /** Все стороны подтвердили — заказ состоялся, начинаем готовить. Раньше — ни одного продукта в дело. */
  private maybeStart(id: HashId, roles: Record<string, Did>) {
    const f = this.dealFile(id);
    if (!f || f.started) return;
    const facts = this.node.party?.deal(id)?.facts ?? [];
    const need = Object.keys(roles).filter(r => r !== 'buyer');
    if (!need.every(r => facts.some(x => x.event === 'accepted' && x.role === r))) return;
    this.saveDeal(id, { ...f, started: true });
    this.opts.log?.(`заказ ${id}: подтвердили все — готовим`);
    for (const fn of this.startListeners) fn(id);
  }
  /** Готово: пакет с пломбой ждёт курьера. */
  ready(id: HashId): Bag {
    const f = this.dealFile(id);
    if (!f?.started) throw new Error('заказ не подтверждён всеми — не готовим');
    const bag: Bag = { part: f.part, kitchen: this.did, items: f.items, seal: toB64u(crypto.getRandomValues(new Uint8Array(8))), at: new Date().toISOString() };
    this.saveDeal(id, { ...f, bag });
    return bag;
  }
  /** Сообщение food.bag: курьер этой сделки забирает готовый пакет. */
  handlers(): Record<string, MessageHandler> {
    return {
      'food.bag': async env => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        const d = this.node.deals().deal(id);
        if (!d || d.agreement.offer.roles.courier !== env.from) throw new AccordError('forbidden', 'это не ваш заказ');
        const f = this.dealFile(id);
        if (!f?.bag) throw new AccordError('conflict', 'ещё не готово');
        this.saveDeal(id, { ...f, handed: true });
        return replyTo(this.node.keys, env, { type: 'food.bag', body: { bag: f.bag as unknown as Json, hash: bagHash(f.bag) } });
      },
    };
  }
}

/** Опубликовать карточку кухни и меню в каталоге индексатора еды (схема meals). */
export async function publishMenu(k: Kitchen, indexer: Did, card: { name: string; cuisine: Cuisine; description?: string }) {
  await k.node.publish(indexer, 'meals', 'meals.kitchen', { ...card, location: k.opts.location } as unknown as Json);
  for (const d of k.opts.menu) await k.node.publish(indexer, 'meals', 'meals.dish', { ...d, location: k.opts.location } as unknown as Json);
}
