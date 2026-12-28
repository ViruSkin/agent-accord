// Example of a workshop node (ADR 0108, profile repair/v0): repair of items or dry cleaning. It takes an item in by a meeting under an act with
// photos and answers for it with a deposit for the declared value. After inspection it names a price; above the limit or without the client's
// consent it does not work. Return is a meeting under an act; not returned in time — the item's value goes to the client by itself.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, replyTo, type Did, type Json, type HashId, type ArbiterFeeCap, type Quote, type MessageHandler, type ProximityLink, type TrustView, writeJson } from 'accord-core';
import { commitAmount, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, PAYOUT, MT, DEFAULT_FEE_CAP, repairPlan, samePlan, checkArbiter, actHash, estimateHash, type Act, type Estimate, type Money, type PlanParams, type QuoteTerms, type RepairPayment } from './profile.ts';

export interface WorkshopOptions {
  chains: Did[]; arbiters: Did[]; arbiter_fee_cap?: ArbiterFeeCap;
  currency: string;
  /** Inspection fee if the client refuses the work; the most expensive item the workshop is ready to answer for. */
  inspection: number; max_value: number;
  /** Price limit for such work; null — we do not do it. */
  limit: (item: string, work: string) => number | null;
  timing: PlanParams;
  /** Accept orders by power of attorney (ADR 0096): whose passports we trust. */
  trust?: () => TrustView;
  log?: (s: string) => void;
}
interface Job { customer: Did; terms: QuoteTerms; pending?: Act; handover?: Act; ret?: Act; estimate?: Estimate; price?: number }

export class Workshop {
  constructor(readonly node: Node, readonly opts: WorkshopOptions) { mkdirSync(this.dir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dir() { return join(this.node.dir, 'repair'); }
  private file(id: string) { return join(this.dir, `${id.replace(':', '-')}.json`); }
  job(id: string): Job | null { return existsSync(this.file(id)) ? JSON.parse(readFileSync(this.file(id), 'utf8')) as Job : null; }
  private save(id: string, j: Job) { writeJson(this.file(id), j); }
  private must(id: string): Job { const j = this.job(id); if (!j) throw new Error('the order is not paid'); return j; }

  behavior(): DealBehavior {
    return {
      ...(this.opts.trust ? { powers: this.node.powerCheck(this.opts.trust) } : {}),
      quote: async req => {
        const b = (req.body ?? {}) as { item?: unknown; work?: unknown; value?: unknown };
        if (typeof b.item !== 'string' || typeof b.work !== 'string' || !Number.isSafeInteger(b.value) || (b.value as number) < 1) throw new AccordError('bad_request', '{ item, work, value }');
        if ((b.value as number) > this.opts.max_value) throw new AccordError('not_offered', 'we do not agree to be liable for such an expensive item');
        const limit = this.opts.limit(b.item, b.work);
        if (limit === null) throw new AccordError('not_offered', 'we do not do this kind of work');
        const m = (amount: number): Money => ({ amount, currency: this.opts.currency });
        const terms: QuoteTerms = { item: b.item, work: b.work, limit: m(Math.max(limit, this.opts.inspection)), inspection: m(this.opts.inspection), value: m(b.value as number), plan: this.opts.timing,
          arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (!ctx.roles.includes('workshop') || ctx.roles.length !== 1) throw new AccordError('forbidden', 'we are only the workshop here');
        if (Object.keys(offer.roles).sort().join(',') !== 'arbiter,customer,workshop') throw new AccordError('forbidden', 'roles: arbiter,customer,workshop');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'our quote is not in the offer');
        const qt = q.terms as unknown as QuoteTerms, p = (offer.terms as unknown as { payment?: RepairPayment }).payment;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'payment must go through a trusted Accord network');
        if (p.currency !== qt.limit.currency) throw new AccordError('forbidden', 'the payment must be in the currency of the price');
        try { checkArbiter(offer, q, this.opts.arbiters); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
        if (!samePlan(p.plan, repairPlan(qt.plan))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
        if (p.keys?.workshop !== qt.deal_key || JSON.stringify(p.pay_to?.workshop) !== JSON.stringify(qt.pay_to) || !p.keys?.arbiter || !p.pay_to?.arbiter) throw new AccordError('forbidden', 'keys and addresses must be from the quotes');
        if (!p.pay_to?.customer) throw new AccordError('forbidden', 'no address to return the item\'s value to');
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        const offer = this.node.deals().deal(e.escrow as HashId)?.agreement.offer, q = offer?.quotes.find(x => x.issuer === this.did);
        if (!offer || !q) return;
        const qt = q.terms as unknown as QuoteTerms, t = offer.terms as Record<string, Json>, p = t.payment as unknown as RepairPayment;
        if (e.kind === 'line' && e.line?.payout === PAYOUT.work && e.line.opening && this.node.paysUs(e.line.opening.recipient.owner)) {
          if (e.line.opening.cap !== qt.limit.amount) { this.opts.log?.(`the limit for ${e.escrow} is wrong — not taking the item in`); return; }
          if (!this.job(e.escrow)) this.save(e.escrow, { customer: offer.roles.customer!, terms: qt });
          if (this.node.hasLine(e.escrow, PAYOUT.value, 'workshop')) return;
          // we answer for the item with money and guarantee the arbiter's fee — before taking the item into our hands
          const aq = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === offer.roles.arbiter)!;
          const fee = ((aq.terms as Record<string, Json>).fee as unknown as Money).amount;
          const r = await this.node.deposit(e.escrow as HashId, 'workshop', p.currency, [{ payout: PAYOUT.value, cap: qt.value.amount, to: p.pay_to.customer! }, { payout: PAYOUT.arbiter, cap: fee, to: p.pay_to.arbiter! }]).catch(err => ({ ok: false, error: (err as Error).message }));
          this.opts.log?.(r.ok ? `order ${e.escrow}: deposit for the item made` : `deposit not made: ${(r as { error?: string }).error}`);
        }
      },
    };
  }

  private act(id: HashId, a: Omit<Act, 'item' | 'at'>): Act {
    const j = this.must(id), act: Act = { ...a, item: j.terms.item, at: new Date().toISOString() };
    this.save(id, { ...j, pending: act });
    return act;
  }
  /** Act of taking in: photos of the item and the defects it already has. */
  handoverAct(id: HashId, o: { photos: string[]; defects: string[] }) { return this.act(id, { kind: 'handover', ...o }); }
  /** Return act: photos, what was done. */
  returnAct(id: HashId, o: { photos: string[]; defects: string[]; done: string }) { return this.act(id, { kind: 'return', ...o }); }
  private async meet(id: HashId, event: 'handed' | 'returned', key: 'handover' | 'ret', link: ProximityLink) {
    const act = this.must(id).pending;
    if (!act || act.kind !== (key === 'ret' ? 'return' : 'handover')) throw new Error('draw up the act first');
    const cosign = await this.node.meet(id, link, { with: 'customer', role: 'workshop', about: actHash(act) });
    const r = await this.node.fact(id, event, { about: actHash(act), cosign: cosign as unknown as Json }, 'workshop');
    if (r.ok) { const { pending: _p, ...rest } = this.must(id); this.save(id, { ...rest, [key]: act }); }
    return r;
  }
  /** Take the item in and give it back — by a meeting under the drawn-up act. */
  takeIn(id: HashId, link: ProximityLink) { return this.meet(id, 'handed', 'handover', link); }
  giveBack(id: HashId, link: ProximityLink) { return this.meet(id, 'returned', 'ret', link); }

  /** After inspection: what to do, price (not above the limit), by when. The network gets only the digest. */
  async estimate(id: HashId, e: Estimate) {
    const j = this.must(id);
    if (!j.handover) throw new Error('we do not have the item yet');
    if (e.price > j.terms.limit.amount) throw new Error('above the limit from the quote — a new agreement is needed');
    this.save(id, { ...j, estimate: e });
    return this.node.fact(id, 'estimate', { about: estimateHash(e) }, 'workshop');
  }
  /** The customer's decision on the current estimate, read from the network: its fact is the only source, a local copy may lag behind. */
  decided(id: HashId): boolean | null {
    const e = this.must(id).estimate, f = this.node.party?.deal(id)?.facts.find(x => x.event === 'decided' && x.role === 'customer');
    const d = f?.data as { about?: unknown; ok?: unknown } | undefined;
    return e && d && d.about === estimateHash(e) ? d.ok === true : null;
  }
  /** Ready: the agreed price if the client accepted it, otherwise only the inspection fee. The client's agent disputes any other amount. */
  async ready(id: HashId) {
    const j = this.must(id), price = j.estimate && this.decided(id) ? j.estimate.price : j.terms.inspection.amount;
    const r = await this.node.fact(id, 'ready', {}, 'workshop', { price: { value: price, to: [j.customer, this.did], commit: commitAmount(price) } });
    if (r.ok) this.save(id, { ...this.must(id), price });
    return r;
  }

  /** The client collects the act they are about to sign and the estimate — checks the digest against the network. */
  handlers(): Record<string, MessageHandler> {
    const mine = (env: { from: Did; body: unknown }) => {
      const j = this.job(String((env.body as { agreement?: unknown } | null)?.agreement ?? ''));
      if (!j || j.customer !== env.from) throw new AccordError('forbidden', 'this is not your order');
      return j;
    };
    return {
      [MT.act]: async env => { const j = mine(env); return replyTo(this.node.keys, env, { type: MT.act, body: { pending: (j.pending ?? null) as unknown as Json, handover: (j.handover ?? null) as unknown as Json,
        // our deposit for the item: a customer acting for the owner sees it only from us
        deposit: (this.node.party?.deal(String((env.body as { agreement?: unknown }).agreement))?.lines.find(l => l?.payout === PAYOUT.value)?.opening ?? null) as unknown as Json } }); },
      [MT.estimate]: async env => { const j = mine(env); return replyTo(this.node.keys, env, { type: MT.estimate, body: { estimate: (j.estimate ?? null) as unknown as Json } }); },
    };
  }
}
