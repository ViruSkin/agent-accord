// Пример узла мастерской (ADR 0108, профиль repair/v0): ремонт вещей или химчистка. Вещь принимает встречей под акт с
// фото, отвечает за неё залогом на объявленную ценность. После осмотра называет цену; дороже предела или без согласия
// заказчика не работает. Возврат — встречей под акт; не вернула к сроку — ценность вещи уходит заказчику сама.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, replyTo, type Did, type Json, type HashId, type ArbiterFeeCap, type Quote, type MessageHandler, type ProximityLink } from 'accord-core';
import { commitAmount, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, PAYOUT, MT, DEFAULT_FEE_CAP, repairPlan, samePlan, checkArbiter, actHash, estimateHash, type Act, type Estimate, type Money, type PlanParams, type QuoteTerms, type RepairPayment } from './profile.ts';

export interface WorkshopOptions {
  chains: Did[]; arbiters: Did[]; arbiter_fee_cap?: ArbiterFeeCap;
  currency: string;
  /** Плата за осмотр, если заказчик от работы отказался; самая дорогая вещь, за которую мастерская готова отвечать. */
  inspection: number; max_value: number;
  /** Предел цены за такую работу; null — такого не делаем. */
  limit: (item: string, work: string) => number | null;
  timing: PlanParams;
  log?: (s: string) => void;
}
interface Job { customer: Did; terms: QuoteTerms; pending?: Act; handover?: Act; ret?: Act; estimate?: Estimate; decided?: boolean; price?: number }

export class Workshop {
  constructor(readonly node: Node, readonly opts: WorkshopOptions) { mkdirSync(this.dir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dir() { return join(this.node.dir, 'repair'); }
  private file(id: string) { return join(this.dir, `${id.replace(':', '-')}.json`); }
  job(id: string): Job | null { return existsSync(this.file(id)) ? JSON.parse(readFileSync(this.file(id), 'utf8')) as Job : null; }
  private save(id: string, j: Job) { writeFileSync(this.file(id), JSON.stringify(j, null, 2) + '\n'); }
  private must(id: string): Job { const j = this.job(id); if (!j) throw new Error('заказ не оплачен'); return j; }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { item?: unknown; work?: unknown; value?: unknown };
        if (typeof b.item !== 'string' || typeof b.work !== 'string' || !Number.isSafeInteger(b.value) || (b.value as number) < 1) throw new AccordError('bad_request', '{ item, work, value }');
        if ((b.value as number) > this.opts.max_value) throw new AccordError('not_offered', 'за такую дорогую вещь не отвечаем');
        const limit = this.opts.limit(b.item, b.work);
        if (limit === null) throw new AccordError('not_offered', 'такого не делаем');
        const m = (amount: number): Money => ({ amount, currency: this.opts.currency });
        const terms: QuoteTerms = { item: b.item, work: b.work, limit: m(Math.max(limit, this.opts.inspection)), inspection: m(this.opts.inspection), value: m(b.value as number), plan: this.opts.timing,
          arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (!ctx.roles.includes('workshop') || ctx.roles.length !== 1) throw new AccordError('forbidden', 'мы здесь только мастерская');
        if (Object.keys(offer.roles).sort().join(',') !== 'arbiter,customer,workshop') throw new AccordError('forbidden', 'роли: arbiter,customer,workshop');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'в предложении нет нашей котировки');
        const qt = q.terms as unknown as QuoteTerms, p = (offer.terms as unknown as { payment?: RepairPayment }).payment;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'оплата — через доверенную сеть Accord');
        try { checkArbiter(offer, q, this.opts.arbiters); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
        if (!samePlan(p.plan, repairPlan(qt.plan))) throw new AccordError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
        if (p.keys?.workshop !== qt.deal_key || JSON.stringify(p.pay_to?.workshop) !== JSON.stringify(qt.pay_to) || !p.keys?.arbiter || !p.pay_to?.arbiter) throw new AccordError('forbidden', 'ключи и адреса — из котировок');
        if (!p.pay_to?.customer) throw new AccordError('forbidden', 'некуда вернуть ценность вещи');
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        const offer = this.node.deals().deal(e.escrow as HashId)?.agreement.offer, q = offer?.quotes.find(x => x.issuer === this.did);
        if (!offer || !q) return;
        const qt = q.terms as unknown as QuoteTerms, t = offer.terms as Record<string, Json>, p = t.payment as unknown as RepairPayment;
        if (e.kind === 'line' && e.line?.payout === PAYOUT.work && e.line.opening?.recipient.owner === this.node.payTo().owner) {
          if (e.line.opening.cap !== qt.limit.amount) { this.opts.log?.(`предел по ${e.escrow} не тот — вещь не принимаем`); return; }
          if (!this.job(e.escrow)) this.save(e.escrow, { customer: offer.roles.customer!, terms: qt });
          if (this.node.hasLine(e.escrow, PAYOUT.value, 'workshop')) return;
          // отвечаем за вещь деньгами и гарантируем плату арбитру — до того, как взяли её в руки
          const aq = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === offer.roles.arbiter)!;
          const fee = ((aq.terms as Record<string, Json>).fee as unknown as Money).amount;
          const r = await this.node.deposit(e.escrow as HashId, 'workshop', p.currency, [{ payout: PAYOUT.value, cap: qt.value.amount, to: p.pay_to.customer! }, { payout: PAYOUT.arbiter, cap: fee, to: p.pay_to.arbiter! }]).catch(err => ({ ok: false, error: (err as Error).message }));
          this.opts.log?.(r.ok ? `заказ ${e.escrow}: залог за вещь внесён` : `залог не внесён: ${(r as { error?: string }).error}`);
        }
        const f = e.kind === 'fact' ? e.change.fact as { event?: string; role?: string; data?: { ok?: unknown } } : null, j = this.job(e.escrow);
        if (f?.event === 'decided' && f.role === 'customer' && j && j.decided === undefined) this.save(e.escrow, { ...j, decided: f.data?.ok === true });
      },
    };
  }

  private act(id: HashId, a: Omit<Act, 'item' | 'at'>): Act {
    const j = this.must(id), act: Act = { ...a, item: j.terms.item, at: new Date().toISOString() };
    this.save(id, { ...j, pending: act });
    return act;
  }
  /** Акт приёма: фото вещи и недостатки, которые уже есть. */
  handoverAct(id: HashId, o: { photos: string[]; defects: string[] }) { return this.act(id, { kind: 'handover', ...o }); }
  /** Акт возврата: фото, что сделано. */
  returnAct(id: HashId, o: { photos: string[]; defects: string[]; done: string }) { return this.act(id, { kind: 'return', ...o }); }
  private async meet(id: HashId, event: 'handed' | 'returned', key: 'handover' | 'ret', link: ProximityLink) {
    const act = this.must(id).pending;
    if (!act || act.kind !== (key === 'ret' ? 'return' : 'handover')) throw new Error('сначала составьте акт');
    const cosign = await this.node.meet(id, link, { with: 'customer', role: 'workshop', about: actHash(act) });
    const r = await this.node.fact(id, event, { about: actHash(act), cosign: cosign as unknown as Json }, 'workshop');
    if (r.ok) { const { pending: _p, ...rest } = this.must(id); this.save(id, { ...rest, [key]: act }); }
    return r;
  }
  /** Принять вещь и отдать её — встречей под составленный акт. */
  takeIn(id: HashId, link: ProximityLink) { return this.meet(id, 'handed', 'handover', link); }
  giveBack(id: HashId, link: ProximityLink) { return this.meet(id, 'returned', 'ret', link); }

  /** После осмотра: что делать, цена (не выше предела), к какому сроку. В сеть — только отпечаток. */
  async estimate(id: HashId, e: Estimate) {
    const j = this.must(id);
    if (!j.handover) throw new Error('вещь ещё не у нас');
    if (e.price > j.terms.limit.amount) throw new Error('дороже предела из котировки — нужен новый договор');
    this.save(id, { ...j, estimate: e });
    return this.node.fact(id, 'estimate', { about: estimateHash(e) }, 'workshop');
  }
  /** Готово: согласованная цена — если заказчик согласился, иначе только плата за осмотр. Другую сумму агент заказчика оспорит. */
  async ready(id: HashId) {
    const j = this.must(id), price = j.estimate && j.decided ? j.estimate.price : j.terms.inspection.amount;
    const r = await this.node.fact(id, 'ready', {}, 'workshop', { price: { value: price, to: [j.customer, this.did], commit: commitAmount(price) } });
    if (r.ok) this.save(id, { ...this.must(id), price });
    return r;
  }

  /** Заказчик забирает акт, который предстоит подписать, и смету — отпечаток сверяет с сетью. */
  handlers(): Record<string, MessageHandler> {
    const mine = (env: { from: Did; body: unknown }) => {
      const j = this.job(String((env.body as { agreement?: unknown } | null)?.agreement ?? ''));
      if (!j || j.customer !== env.from) throw new AccordError('forbidden', 'это не ваш заказ');
      return j;
    };
    return {
      [MT.act]: async env => { const j = mine(env); return replyTo(this.node.keys, env, { type: MT.act, body: { pending: (j.pending ?? null) as unknown as Json, handover: (j.handover ?? null) as unknown as Json } }); },
      [MT.estimate]: async env => { const j = mine(env); return replyTo(this.node.keys, env, { type: MT.estimate, body: { estimate: (j.estimate ?? null) as unknown as Json } }); },
    };
  }
}
