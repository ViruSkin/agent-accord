// Example: a bank that takes deposits and a guarantee fund (profile savings/v0, ADR 0171). The bank takes the money only after the network has accepted
// its statement of promises with this deposit, and gives it back itself by a one-shot trigger. The fund watches the same deals: the bank is late — the
// fund pays by its own trigger, nobody has to ask; then it is the one who has suffered from the bank.
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, atTime, selectDisclosures, writeJson, type Did, type HashId, type Json, type Offer } from 'accord-core';
import { hex, randomField, type DealEvent, type Owed } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { Reserve } from '../../src/promises.ts';
import { BANK_CLAIM, FUND_CLAIM, PAYOUT, PROFILE, commitsOf, dueAt, guaranteedOf, interest, savingsPlan, same, type BankTerms, type FundTerms, type Payment, type PlanParams } from './profile.ts';

interface Kept { taken_at: number; withdrawn_at?: number; done?: boolean }
interface CommonOptions { chains: Did[]; currency: string; log?: (s: string) => void }

/** What the bank and the fund have in common: the deposits they answer for, the reserve, one trigger for each deposit. */
abstract class Keeper {
  readonly reserve: Reserve;
  protected busy = new Set<string>();
  private timers = new Map<string, () => void>();
  constructor(readonly node: Node, readonly opts: CommonOptions, private readonly role: 'bank' | 'fund') {
    mkdirSync(this.dir, { recursive: true });
    this.reserve = new Reserve(node, () => this.owed(), s => opts.log?.(s));
  }
  get did(): Did { return this.node.did; }
  private get dir() { return join(this.node.dir, `savings-${this.role}`); }
  private file(id: string) { return join(this.dir, `${id.replace(':', '-')}.json`); }
  kept(id: string): Kept | null { return existsSync(this.file(id)) ? JSON.parse(readFileSync(this.file(id), 'utf8')) as Kept : null; }
  protected keep(id: string, k: Kept) { writeJson(this.file(id), k); }
  protected offer(id: string): Offer | null { const o = this.node.deals().deal(id as HashId)?.agreement.offer; return o?.profile === PROFILE ? o : null; }
  protected terms(o: Offer) { return { bank: o.quotes.find(q => q.issuer === o.roles.bank)!.terms as unknown as BankTerms, fund: o.quotes.find(q => q.issuer === o.roles.fund)!.terms as unknown as FundTerms }; }
  protected abstract sum(o: Offer): number;
  private owed(): Owed[] {
    return readdirSync(this.dir).map(n => n.replace(/\.json$/, '').replace('-', ':')).filter(id => !this.kept(id)!.done && !this.node.closure(id)).map(id => ({ deal: id as HashId, amount: this.sum(this.offer(id)!) }));
  }
  protected passport(claim: string): Json {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new AccordError('unavailable', 'there is no passport');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['organization', 'legal_name', claim]) } as unknown as Json;
  }
  /** The offer is made of our quote and the other one, by the plan of the profile. */
  protected check(offer: Offer): { bank: BankTerms; fund: FundTerms; pay: Payment } {
    const no = (m: string) => new AccordError('forbidden', m), pay = (offer.terms as unknown as { payment?: Payment }).payment;
    if (Object.keys(offer.roles).sort().join() !== 'bank,fund,saver' || offer.quotes.length !== 2) throw no('roles: saver, bank and fund, with the quotes of both');
    const t = this.terms(offer);
    if (t.bank.what !== 'deposit' || t.fund.what !== 'guarantee' || t.fund.bank !== offer.roles.bank || t.fund.limit.currency !== t.bank.principal.currency) throw no('the quotes do not fit each other');
    if (!pay || pay.mode !== 'chain-escrow' || !this.opts.chains.includes(pay.chain) || pay.currency !== this.opts.currency || t.bank.principal.currency !== this.opts.currency) throw no('payment must go through a trusted Accord network');
    if (!same(pay.plan, savingsPlan(t.bank.plan, commitsOf(t.bank, t.fund)))) throw no(`the payment does not follow profile ${PROFILE}`);
    if (pay.keys?.bank !== t.bank.deal_key || pay.keys.fund !== t.fund.deal_key || !pay.keys.saver || !pay.pay_to?.saver || !same(pay.pay_to.bank, t.bank.pay_to)) throw no('the keys and addresses must be from the quotes');
    return { ...t, pay };
  }
  /** One trigger for each deposit; a new moment takes the place of the old one. */
  protected at(id: string, moment: number, fn: () => Promise<unknown>) {
    this.timers.get(id)?.();
    this.timers.set(id, atTime(moment, () => { this.timers.delete(id); void fn().catch(e => this.opts.log?.(`${this.role} ${id}: ${(e as Error).message}`)); }));
  }
  protected async finish(id: string) {
    const k = this.kept(id);
    if (!k || k.done) return;
    this.timers.get(id)?.(); this.timers.delete(id);
    this.keep(id, { ...k, done: true });
    await this.reserve.state();
  }
  /** First the promise is stated on the network, then our word in the deal; no room in the reserve — the saver's money goes back by itself. */
  protected async promise(id: HashId, event: string) {
    if (this.busy.has(id) || this.kept(id)?.done || this.node.party?.deal(id)?.closed) return;
    this.busy.add(id);
    try {
      this.keep(id, { taken_at: Date.now() });
      try {
        await this.reserve.state();
        const r = await this.node.fact(id, event, {}, this.role);
        if (!r.ok) throw new Error(r.error ?? 'the network did not accept it');
      } catch (err) { this.keep(id, { taken_at: Date.now(), done: true }); throw err; }
    } finally { this.busy.delete(id); }
    this.arm(id);
  }
  /** Put the money back to the saver under a hidden condition. */
  protected async put(id: HashId, payout: number, amount: number, salt: string) {
    if (this.busy.has(id) || this.node.hasLine(id, payout, this.role) || this.node.party?.deal(id)?.closed) return;
    this.busy.add(id);
    try {
      const o = this.offer(id)!, pay = (o.terms as unknown as { payment: Payment }).payment;
      const r = await this.node.deposit(id, this.role, pay.currency, [{ payout, cap: amount, to: pay.pay_to.saver! }], { min: amount, salt });
      if (!r.ok) throw new Error(`the money was not put in: ${r.error}`);
    } finally { this.busy.delete(id); }
  }
  protected fact(e: DealEvent) { return e.kind === 'fact' && e.first ? e.change.fact as unknown as { event: string; role: string } : null; }
  protected paidBack(e: DealEvent) { return e.kind === 'released' && (e.line?.payout === PAYOUT.bank || e.line?.payout === PAYOUT.fund); }
  protected abstract onEvent(e: DealEvent, offer: Offer): Promise<unknown>;
  protected escrow = async (e: DealEvent) => { const o = this.offer(e.escrow); if (o) await this.onEvent(e, o).catch(err => this.opts.log?.(`${this.role} ${e.escrow}: ${(err as Error).message}`)); };
  protected abstract arm(id: HashId): void;
  resume() { this.reserve.resume(); for (const n of readdirSync(this.dir)) { const id = n.replace(/\.json$/, '').replace('-', ':') as HashId; if (!this.kept(id)!.done) this.arm(id); } }
  stop() { this.reserve.stop(); for (const c of this.timers.values()) c(); this.timers.clear(); }
}

export interface BankOptions extends CommonOptions { min: number; max: number; /** For the whole term, in basis points; early — if withdrawn before it. */ rate_bp: number; early_bp: number; plan: PlanParams; /** How long before the deadline the money is put back. */ margin_ms: number; /** All payments are stopped (a failure, a court): the fund pays instead. */ frozen?: () => boolean }
export class SavingsBank extends Keeper {
  constructor(node: Node, readonly o: BankOptions) { super(node, o, 'bank'); }
  protected sum(offer: Offer) { return this.terms(offer).bank.full; }
  behavior(): DealBehavior {
    const o = this.o;
    return {
      quote: async req => {
        const amount = (req.body as { amount?: unknown } | null)?.amount;
        if (!Number.isSafeInteger(amount) || (amount as number) < o.min || (amount as number) > o.max) throw new AccordError('limit', `amount — from ${o.min} to ${o.max}`);
        const n = amount as number;
        const terms: BankTerms = { what: 'deposit', principal: { amount: n, currency: o.currency }, full: interest(n, o.rate_bp), early: interest(n, o.early_bp), plan: o.plan, salts: { full: hex(randomField()), early: hex(randomField()) },
          reserve: this.reserve.id, credential: this.passport(BANK_CLAIM), deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => { if (ctx.roles.join() !== 'bank' || !ctx.myQuotes[0]) throw new AccordError('forbidden', 'our quote is not in the offer'); this.check(offer); },
      replay: true, escrow: this.escrow,
    };
  }
  protected async onEvent(e: DealEvent, offer: Offer) {
    const id = e.escrow as HashId, t = this.terms(offer).bank;
    if (e.kind === 'line' && e.line?.payout === PAYOUT.principal && e.line.opening && this.node.paysUs(e.line.opening.recipient.owner) && !this.node.hasFact(id, 'taken', 'bank') && !this.busy.has(id)) {
      if (e.line.opening.cap !== t.principal.amount || e.line.opening.currency !== t.principal.currency) throw new Error('not the sum of the quote');
      await this.promise(id, 'taken');
    }
    const f = this.fact(e), k = this.kept(id);
    if (f?.event === 'withdraw' && f.role === 'saver' && k && !k.done) { this.keep(id, { ...k, withdrawn_at: Date.now() }); await this.put(id, PAYOUT.bank, t.early, t.salts.early); }
    if (this.paidBack(e) || e.kind === 'closed') await this.finish(id);
  }
  protected override async put(id: HashId, payout: number, amount: number, salt: string) { if (!this.o.frozen?.()) await super.put(id, payout, amount, salt); }
  protected arm(id: HashId) {
    const k = this.kept(id)!, t = this.terms(this.offer(id)!).bank, early = k.withdrawn_at !== undefined;
    this.at(id, early ? Date.now() : k.taken_at + t.plan.term_ms - this.o.margin_ms, () => early ? this.put(id, PAYOUT.bank, t.early, t.salts.early) : this.put(id, PAYOUT.bank, t.full, t.salts.full));
  }
}

export interface FundOptions extends CommonOptions { /** Banks whose deposits are guaranteed, and up to what sum each. */ banks: Did[]; limit: number }
export class GuaranteeFund extends Keeper {
  constructor(node: Node, readonly o: FundOptions) { super(node, o, 'fund'); }
  protected sum(offer: Offer) { const t = this.terms(offer); return guaranteedOf(t.bank, t.fund); }
  behavior(): DealBehavior {
    const o = this.o;
    return {
      quote: async req => {
        const bank = (req.body as { bank?: unknown } | null)?.bank as Did;
        if (!o.banks.includes(bank)) throw new AccordError('not_offered', 'we do not guarantee this bank');
        const terms: FundTerms = { what: 'guarantee', bank, limit: { amount: o.limit, currency: o.currency }, salt: hex(randomField()), reserve: this.reserve.id, credential: this.passport(FUND_CLAIM), deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (ctx.roles.join() !== 'fund' || !ctx.myQuotes[0]) throw new AccordError('forbidden', 'our quote is not in the offer');
        this.check(offer);
        if (!o.banks.includes(offer.roles.bank!)) throw new AccordError('forbidden', 'we do not guarantee this bank any more');
      },
      replay: true, escrow: this.escrow,
    };
  }
  protected async onEvent(e: DealEvent, _offer: Offer) {
    const id = e.escrow as HashId, f = this.fact(e), k = this.kept(id);
    if (e.kind === 'opened' && !this.node.hasFact(id, 'guaranteed', 'fund')) await this.promise(id, 'guaranteed');
    if (f?.event === 'withdraw' && f.role === 'saver' && k && !k.done) { this.keep(id, { ...k, withdrawn_at: Date.now() }); this.arm(id); }
    if (this.paidBack(e) || e.kind === 'closed') await this.finish(id);
  }
  protected arm(id: HashId) {
    const k = this.kept(id)!, t = this.terms(this.offer(id)!);
    this.at(id, dueAt(t.bank.plan, k.taken_at, k.withdrawn_at), async () => { await this.put(id, PAYOUT.fund, guaranteedOf(t.bank, t.fund), t.fund.salt); this.opts.log?.(`the bank has not returned the deposit ${id}: paid by the fund`); });
  }
}
