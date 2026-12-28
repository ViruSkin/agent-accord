// Example of wages at an employer node (ADR 0123, profile payroll/v0). The worker's agent comes for each period itself; the node answers with
// the pay computed by the contract and, once the deal is concluded, locks the money and the shares in the network. From then on the
// employer cannot hold the pay back. Paying many people is many independent deals: nobody waits for the others.
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, offerId, replyTo, seal, unseal, verifyCredentialBundle, withoutSeat, writeJson,
  type ArbiterFeeCap, type CallResult, type Did, type HashId, type Json, type MessageHandler, type TrustFeed } from 'accord-core';
import { checkLot, hex, randomField, seatOf, type DealEvent } from '../../../accord-chain/src/index.ts';
import { acceptedUntil, type Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { DEFAULT_FEE_CAP, MT_LEAVE, MT_NOTICE, PAYOUT, PROFILE, jobErrors, lastAfter, leaveEarned, payOf, payPlan, payTax, payday, payoutsOf, periodAt, periodStart, priceErrors, sameJson,
  type BundleT, type Ending, type JobTerms, type Money, type PayPart, type PayrollPayment, type PeriodTerms } from './profile.ts';

export interface PayrollOptions {
  chains: Did[];
  /** Whose passports are trusted. */
  trust: TrustFeed;
  /** Trusted arbiters (a live list). */
  arbiters: Did[];
  arbiter_fee_cap?: ArbiterFeeCap;
  /** The last auction result for a security: the price of the shares in the pay. */
  price?: (asset: string) => CallResult | null;
  log?: (s: string) => void;
}
/** The worker's clock may be a little ahead of ours. */
const SKEW_MS = 2_000;
export type JobInput = Omit<JobTerms, 'salary'> & { salary: Money };
/** What the employer keeps about a contract. taken — which deal pays a period; until — accepted but not concluded yet. */
interface File { employee: Did; terms: JobTerms; salary: Money; leave_used: number; bonus: Record<string, number>; ending?: Ending; taken: Record<string, { deal: string; until?: number }> }
/** The last period whose pay is locked or about to be. */
const lockedIn = (f: File) => Math.max(-1, ...Object.keys(f.taken).map(Number));

export class Payroll {
  private readonly offers = new Map<Did, JobInput>();
  private readonly locking = new Set<string>();
  constructor(readonly node: Node, readonly opts: PayrollOptions) { mkdirSync(this.dir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dir() { return join(this.node.dir, 'payroll'); }
  private path(id: string) { return join(this.dir, `${id.replace(':', '-')}.json`); }
  private file(id: string): File | null { return existsSync(this.path(id)) ? JSON.parse(readFileSync(this.path(id), 'utf8')) as File : null; }
  private save(id: string, f: File) { writeJson(this.path(id), f); }
  private own(id: unknown, from: Did): File {
    const f = typeof id === 'string' ? this.file(id) : null;
    if (!f || f.employee !== from) throw new AccordError('forbidden', 'this is not your contract');
    return f;
  }

  /** Offer a contract to a person (for example, after hiring under hire/v0): only they can get the quote. */
  offer(employee: Did, job: JobInput) {
    const e = jobErrors({ ...job, salary: null });
    if (e.length) throw new Error(e.join('; '));
    this.offers.set(employee, job);
  }
  /** A bonus on top of the salary for a period whose pay is not locked yet. */
  bonus(id: HashId, period: number, amount: number) {
    const f = this.file(id)!;
    if (!Number.isSafeInteger(amount) || amount < 0 || f.taken[period]) throw new Error('the pay for this period is already locked');
    this.save(id, { ...f, bonus: { ...f.bonus, [period]: amount } });
  }
  /** The employer ends the work: the worker learns it from the next quote; the last period follows from the notice term, with severance. */
  giveNotice(id: HashId): Ending {
    const f = this.file(id)!;
    if (f.ending) return f.ending;
    const now = Date.now(), ending: Ending = { by: 'employer', at: new Date(now).toISOString(), period: lastAfter(f.terms, now, lockedIn(f)) };
    this.save(id, { ...f, ending });
    return ending;
  }
  /** The work was not done: the payout stops until the arbiter's ruling. Possible only before the payday. */
  async dispute(deal: HashId, reason: string) {
    const r = await this.node.fact(deal, 'disputed', { reason }, 'employer');
    if (!r.ok) throw new Error(r.error ?? 'the network did not accept the dispute');
    return this.node.openDispute(deal, reason);
  }

  behavior(): DealBehavior {
    const cap = this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP;
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { contract?: unknown; period?: unknown; shares_bp?: unknown };
        if (b.contract === undefined) {
          const job = this.offers.get(req.from);
          if (!job) throw new AccordError('forbidden', 'there is no job offer for you');
          const terms: JobTerms = { ...job, salary: await seal(job.salary as unknown as Json, [req.from, this.did]) as unknown as Json };
          return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 7 * 86_400_000 };
        }
        const f = this.own(b.contract, req.from), k = Number(b.period), bp = Number(b.shares_bp ?? 0), t = f.terms;
        if (!Number.isSafeInteger(k) || k < 0 || Date.now() < periodStart(t, k) - SKEW_MS || Date.now() >= payday(t, k)) throw new AccordError('conflict', `period ${k} is not the current one`);
        if (f.ending && k > f.ending.period) throw new AccordError('conflict', 'the work has ended');
        this.checkFree(f, k);
        if (!Number.isSafeInteger(bp) || bp < 0 || bp > (t.shares?.max_bp ?? 0)) throw new AccordError('bad_request', `shares: from 0 to ${t.shares?.max_bp ?? 0} basis points of the salary`);
        const price = bp ? this.opts.price?.(t.shares!.asset) ?? null : null;
        if (bp && (!price || priceErrors(t.shares!, f.salary.currency, price).length)) throw new AccordError('unavailable', 'there is no recent price of the shares');
        const pay = payOf(t, { salary: f.salary, period: k, shares_bp: bp, leave_used: f.leave_used, bonus: f.bonus[k] ?? 0, ...(f.ending ? { ending: f.ending } : {}), ...(price ? { price, salt: hex(randomField()) } : {}) });
        const w = this.node.party?.wallet;
        if (pay.shares && (w?.balance(pay.shares.asset) ?? 0) < pay.shares.units) throw new AccordError('unavailable', 'we do not have enough shares right now');
        if ((w?.balance(pay.currency) ?? 0) < pay.salary + pay.advance) throw new AccordError('unavailable', 'we cannot lock the pay right now');
        const terms: PeriodTerms = { contract: b.contract as string, period: k, pay: await seal(pay as unknown as Json, [req.from, this.did]) as unknown as Json, ...(f.ending ? { ending: f.ending } : {}),
          arbiters: [...this.opts.arbiters], arbiter_fee_cap: cap, require_arbiter: true, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 60_000 };
      },
      accept: async (offer, ctx) => {
        const no = (m: string) => new AccordError('forbidden', m), q = ctx.myQuotes[0], t = offer.terms as Record<string, Json>;
        if (!q || Object.keys(offer.roles).sort().join(',') !== 'employee,employer' || ctx.roles.join() !== 'employer') throw no('roles: employee and employer, with our quote');
        const employee = offer.roles.employee!;
        if ((q.terms as Record<string, Json>).contract === undefined) {
          if (!this.offers.has(employee)) throw no('there is no job offer for this person');
          const v = verifyCredentialBundle(await unseal(t.credential as never, this.node.keys).catch(() => null), employee, this.opts.trust.view);
          if (!v.ok || v.claims.human !== true) throw no('a personal passport is required');
          return;
        }
        const qt = q.terms as unknown as PeriodTerms, pay = await unseal(qt.pay as never, this.node.keys) as unknown as PayPart;
        const f = this.own(qt.contract, employee);                         // from here to the end without waiting: the file does not change under us
        const p = t.payment as unknown as PayrollPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain) || p.currency !== pay.currency) throw no('payment must go through a trusted Accord network in the currency of the salary');
        if (!checkLot(offer, [qt], this.opts.arbiters, cap)) throw no('there is no suitable common arbiter');
        if (!sameJson(withoutSeat(p.plan), payPlan(f.terms, qt.period, pay))) throw no(`the plan does not follow profile ${PROFILE}`);
        if (p.keys?.employer !== qt.deal_key || !p.keys.employee || !p.pay_to?.employee) throw no('keys and addresses must be from the quote');
        // what was agreed after the quote (a leave, a notice) changes the pay: a new quote is needed
        if (pay.leave_used !== f.leave_used || !sameJson(qt.ending ?? null, f.ending ?? null)) throw new AccordError('conflict', 'the pay has changed, ask for a new quote');
        this.checkFree(f, qt.period);
        this.save(qt.contract, { ...f, taken: { ...f.taken, [qt.period]: { deal: offerId(offer), until: acceptedUntil(offer) } } });
      },
      concluded: async a => {
        const q = a.offer.quotes.find(x => x.issuer === this.did)!, id = offerId(a.offer);
        if ((q.terms as Record<string, Json>).contract === undefined) {
          if (this.file(id)) return;
          const terms = q.terms as unknown as JobTerms;
          this.save(id, { employee: a.offer.roles.employee!, terms, salary: await unseal(terms.salary as never, this.node.keys) as unknown as Money, leave_used: 0, bonus: {}, taken: {} });
          this.offers.delete(a.offer.roles.employee!);
          return;
        }
        const qt = q.terms as unknown as PeriodTerms, f = this.file(qt.contract)!;
        this.save(qt.contract, { ...f, taken: { ...f.taken, [qt.period]: { deal: id } } });
        // proofs take seconds: the worker's agent sees the lock in the network, it does not wait for our answer
        void this.secure(id).catch(e => this.opts.log?.(`pay ${id}: ${(e as Error).message}`));
      },
      escrow: async (e: DealEvent) => {
        // opened, but the node stopped before the deposits: the snapshot after a restart brings us back here
        if (e.kind === 'line' || e.kind === 'opened') await this.secure(e.escrow as HashId);
      },
      replay: true,
    };
  }
  /** A period is paid by one deal. An accepted one that was never concluded, or one we did not manage to lock, does not hold the period. */
  private checkFree(f: File, k: number) {
    const x = f.taken[k];
    if (x && (x.until === undefined ? this.locking.has(x.deal) || !!this.node.party?.deal(x.deal) || !!this.node.closure(x.deal) : x.until > Date.now())) throw new AccordError('conflict', `the pay for period ${k} is already locked`);
  }

  /** Lock the pay: the money by opening the deal, then the guarantee of the arbiter's fee and the shares as deposits. Repeating is harmless. */
  private async secure(id: HashId) {
    const d = this.node.deals().deal(id), offer = d?.agreement.offer, q = offer?.quotes.find(x => x.issuer === this.did), qt = q?.terms as unknown as PeriodTerms | undefined;
    if (!offer || d!.status !== 'concluded' || !qt?.contract || this.locking.has(id)) return;
    const f = this.file(qt.contract);
    if (f?.taken[qt.period]?.deal !== id || Date.now() >= payday(f.terms, qt.period) || this.node.closure(id)) return;
    this.locking.add(id);
    try {
      const party = this.node.party!, p = (offer.terms as Record<string, Json>).payment as unknown as PayrollPayment, pay = await unseal(qt.pay as never, this.node.keys) as unknown as PayPart;
      const to = p.pay_to.employee!, at = payoutsOf(pay), seat = seatOf(offer)!, tax = payTax(f.terms, qt.period, pay);
      const must = async (what: string, r: Promise<{ ok: boolean; error?: string | null }>) => { const x = await r; if (!x.ok) throw new Error(`${what}: ${x.error}`); };
      if (!party.deal(id)) await must('the pay is not locked', party.lock(id, { plan: p.plan, keys: p.keys, currency: p.currency, lines: [{ cap: pay.salary, to, tax }, ...(pay.advance ? [{ cap: pay.advance, to, tax }] : [])] }));
      if (pay.shares && !this.node.hasLine(id, at.shares, 'employer')) await must('the shares are not deposited',
        this.node.deposit(id, 'employer', pay.shares.asset, [{ payout: at.shares, cap: pay.shares.units, to, tax }], { min: pay.shares.units, salt: pay.shares.salt }));
      if (!this.node.hasLine(id, PAYOUT.arbiter, 'employer')) await must('the arbiter guarantee is not deposited', this.node.deposit(id, 'employer', p.currency, [{ payout: PAYOUT.arbiter, cap: seat.fee.amount, to: seat.pay_to }]));
      this.opts.log?.(`contract ${qt.contract}: the pay for period ${qt.period} is locked`);
    } finally { this.locking.delete(id); }
  }
  /** After a restart: lock what was concluded but not locked. */
  async resume() {
    for (const n of readdirSync(this.dir)) for (const x of Object.values((JSON.parse(readFileSync(join(this.dir, n), 'utf8')) as File).taken)) if (x.until === undefined) await this.secure(x.deal as HashId).catch(e => this.opts.log?.((e as Error).message));
  }

  handlers(): Record<string, MessageHandler> {
    return {
      // the worker ends the work: the answer names the last period
      [MT_NOTICE]: async env => {
        const id = (env.body as { contract?: unknown } | null)?.contract, f = this.own(id, env.from), now = Date.now();
        const ending = f.ending ?? { by: 'employee' as const, at: new Date(now).toISOString(), period: lastAfter(f.terms, now, lockedIn(f)) };
        if (!f.ending) this.save(id as string, { ...f, ending });
        return replyTo(this.node.keys, env, { type: MT_NOTICE, body: { ending } as unknown as Json });
      },
      // paid leave: within the earned days; both sides keep the count, the signed answer is the evidence
      [MT_LEAVE]: async env => {
        const b = (env.body ?? {}) as { contract?: unknown; days?: unknown }, f = this.own(b.contract, env.from), days = Number(b.days);
        const left = leaveEarned(f.terms, periodAt(f.terms, Date.now())) - f.leave_used;
        if (!Number.isSafeInteger(days) || days < 1 || days > left) throw new AccordError('conflict', `days of paid leave left: ${left}`);
        this.save(b.contract as string, { ...f, leave_used: f.leave_used + days });
        return replyTo(this.node.keys, env, { type: MT_LEAVE, body: { contract: b.contract as string, days, leave_used: f.leave_used + days } });
      },
    };
  }
}
