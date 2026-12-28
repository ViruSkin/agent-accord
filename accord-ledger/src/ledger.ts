// A simulator of the Accord settlement network: accounts, escrow under an agreement, payouts by fulfillment facts. spec: 05, ADR 0004
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createKeyFile, loadKeyFile, replyTo, AccordError, verifyAgreement, planErrors, planTotal, verifyFact, evalCond, payoutAmount, isDid,
  toB64u, signClosure, signStake, type Closure, type StakeReceipt, MT_LEDGER_STAKE, MT_LEDGER_STAKE_RESOLVE, MT_LEDGER_STAKE_RECEIPT,
  MT_LEDGER_TRANSFER, MT_LEDGER_ESCROW_OPEN, MT_LEDGER_FACT, MT_LEDGER_ACCOUNT, MT_LEDGER_ESCROW, MT_LEDGER_ESCROW_DEPOSIT, rolesOf, forfeitedRoles,
  type KeyPair, type Did, type HashId, type Json, type MessageHandler, type Agreement, type EscrowPlan, type ReceivedFact, type EscrowView, type EscrowState, type Cond, type EscrowChange, type StreamHandler,
  MT_LEDGER_SUBSCRIBE, MT_LEDGER_UPDATE,
} from 'accord-core';

type Balances = Record<string, Record<string, number>>; // did → currency → amount

export interface Escrow {
  id: HashId;
  agreement: Agreement;
  plan: EscrowPlan;
  payer: Did;
  locked: number;
  funded_at: number;
  facts: ReceivedFact[];
  paid: Record<string, { amount: number; at: number }>; // payout index → amount and time
  cancelled: Record<string, number>;                    // payout index → when it was cancelled
  deposits: { role: string; party: Did; amount: number; at: number; returned: number | null }[];
  refunded: number;
  state: EscrowState;
  closure?: Closure;
}

const fname = (id: string) => id.replace(':', '-');

export class Ledger {
  private listeners = new Set<(e: Escrow, change: EscrowChange) => void>();
  private accountListeners = new Set<(did: Did) => void>();
  /** A change of an account's balance — at the moment the funds move. */
  onAccount(fn: (did: Did) => void): () => void { this.accountListeners.add(fn); return () => this.accountListeners.delete(fn); }
  private constructor(readonly dir: string, readonly keys: KeyPair, private readonly clock: () => number) {}

  /** Every change of an escrow — at the moment it happens. Returns an unsubscribe function. */
  onChange(fn: (e: Escrow, change: EscrowChange) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private emit(e: Escrow, change: EscrowChange) { for (const fn of this.listeners) { try { fn(e, change); } catch { /* a subscriber does not break the ledger */ } } }

  static paths(dir: string) {
    return { keys: join(dir, 'keys.json'), accounts: join(dir, 'accounts.json'), escrows: join(dir, 'escrows'), ops: join(dir, 'ops.jsonl'), stakes: join(dir, 'stakes.json') };
  }
  static async init(dir: string, clock?: () => number): Promise<Ledger> { createKeyFile(Ledger.paths(dir).keys); return Ledger.open(dir, clock); }
  static async open(dir: string, clock: () => number = () => Date.now()): Promise<Ledger> {
    const p = Ledger.paths(dir);
    const keys = loadKeyFile(p.keys);
    mkdirSync(p.escrows, { recursive: true });
    if (!existsSync(p.accounts)) writeFileSync(p.accounts, '{}\n');
    return new Ledger(dir, keys, clock);
  }
  get did(): Did { return this.keys.did; }

  // ---------- accounts ----------

  balances(): Balances { return JSON.parse(readFileSync(Ledger.paths(this.dir).accounts, 'utf8')) as Balances; }
  balance(did: Did, currency: string): number { return this.balances()[did]?.[currency] ?? 0; }
  private saveBalances(b: Balances) { writeFileSync(Ledger.paths(this.dir).accounts, JSON.stringify(b, null, 2) + '\n'); }
  private op(o: Record<string, Json>) { appendFileSync(Ledger.paths(this.dir).ops, JSON.stringify({ at: new Date(this.clock()).toISOString(), ...o }) + '\n'); }

  private move(from: Did | null, to: Did | null, amount: number, currency: string, why: string) {
    if (!Number.isSafeInteger(amount) || amount < 0) throw new AccordError('bad_request', 'amount: integer ≥ 0');
    const b = this.balances();
    if (from) {
      const have = b[from]?.[currency] ?? 0;
      if (have < amount) throw new AccordError('insufficient_funds', `insufficient funds: have ${have}, need ${amount} ${currency}`);
      (b[from] ??= {})[currency] = have - amount;
    }
    if (to) (b[to] ??= {})[currency] = (b[to]?.[currency] ?? 0) + amount;
    this.saveBalances(b);
    this.op({ op: why, from, to, amount, currency });
    for (const d of [from, to]) if (d) for (const fn of this.accountListeners) { try { fn(d); } catch { /* */ } }
  }

  /** Issuing funds — only the simulator's operator (there is no real money in the concept). */
  mint(to: Did, amount: number, currency: string) { if (!isDid(to)) throw new Error('did'); this.move(null, to, amount, currency, 'mint'); }
  transfer(from: Did, to: Did, amount: number, currency: string) { if (!isDid(to)) throw new AccordError('bad_request', 'to: did'); this.move(from, to, amount, currency, 'transfer'); }

  // ---------- stakes outside deals ----------

  stakes(): Record<string, StakeReceipt> { const p = Ledger.paths(this.dir).stakes; return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {}; }
  private saveStakes(s: Record<string, StakeReceipt>) { writeFileSync(Ledger.paths(this.dir).stakes, JSON.stringify(s, null, 2) + '\n'); }

  /** A participant locks a stake in favor of a beneficiary (for example, an arbiter with an accreditor). */
  lockStake(from: Did, b: unknown): StakeReceipt {
    const x = b as { beneficiary?: unknown; amount?: unknown; currency?: unknown; purpose?: unknown } | null;
    if (!isDid(x?.beneficiary) || !Number.isSafeInteger(x!.amount) || (x!.amount as number) <= 0 || typeof x!.currency !== 'string') throw new AccordError('bad_request', '{ beneficiary, amount, currency, purpose }');
    this.move(from, null, x!.amount as number, x!.currency as string, 'stake_lock');
    const r = signStake(this.keys, { id: toB64u(crypto.getRandomValues(new Uint8Array(12))), party: from, beneficiary: x!.beneficiary as Did, amount: x!.amount as number,
      currency: x!.currency as string, purpose: String(x!.purpose ?? ''), at: new Date(this.clock()).toISOString(), state: 'locked' });
    const all = this.stakes(); all[r.id] = r; this.saveStakes(all);
    return r;
  }

  /** The stake's beneficiary returns it to the owner or seizes it (for a violation). */
  resolveStake(from: Did, b: unknown): StakeReceipt {
    const x = b as { id?: unknown; action?: unknown } | null;
    const all = this.stakes();
    const s = typeof x?.id === 'string' ? all[x.id] : undefined;
    if (!s) throw new AccordError('not_found', 'no such stake');
    if (s.beneficiary !== from) throw new AccordError('forbidden', 'only the beneficiary can resolve the stake');
    if (s.state !== 'locked') throw new AccordError('conflict', 'the stake has already been resolved');
    if (x!.action !== 'release' && x!.action !== 'slash') throw new AccordError('bad_request', 'action: release | slash');
    this.move(null, x!.action === 'release' ? s.party : s.beneficiary, s.amount, s.currency, `stake_${x!.action}`);
    const { sig: _s, v: _v, ledger: _l, ...rest } = s;
    const r = signStake(this.keys, { ...rest, state: x!.action === 'release' ? 'released' : 'slashed', at: new Date(this.clock()).toISOString() });
    all[r.id] = r; this.saveStakes(all);
    return r;
  }

  // ---------- escrow ----------

  private ePath(id: string) { return join(Ledger.paths(this.dir).escrows, `${fname(id)}.json`); }
  escrow(id: HashId): Escrow | null { return existsSync(this.ePath(id)) ? JSON.parse(readFileSync(this.ePath(id), 'utf8')) as Escrow : null; }
  escrows(): Escrow[] { const d = Ledger.paths(this.dir).escrows; return readdirSync(d).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(join(d, f), 'utf8')) as Escrow); }
  private saveEscrow(e: Escrow) { writeFileSync(this.ePath(e.id), JSON.stringify(e, null, 2) + '\n'); }

  /** The payer locks the amount under a concluded agreement. */
  openEscrow(from: Did, agreement: unknown): Escrow {
    const v = verifyAgreement(agreement);
    if (!v.ok) throw new AccordError('bad_request', v.errors.join('; '));
    if (!v.complete) throw new AccordError('bad_request', 'the agreement is not concluded: not everyone has signed');
    const plan = (v.offer.terms as { payment?: unknown } | null)?.payment as EscrowPlan;
    const pe = planErrors(plan, v.offer);
    if (pe.length) throw new AccordError('bad_request', `payment plan: ${pe.join('; ')}`);
    if (plan.ledger !== this.did) throw new AccordError('bad_request', 'the payment plan names another ledger');
    const payer = v.offer.roles[plan.payer]!;
    if (payer !== from) throw new AccordError('forbidden', 'only the payer under the agreement can lock the funds');
    if (this.escrow(v.id)) throw new AccordError('conflict', 'funds are already locked for this agreement');
    const total = planTotal(plan);
    this.move(payer, null, total, plan.currency, 'escrow_lock');
    const e: Escrow = { id: v.id, agreement: agreement as Agreement, plan, payer, locked: total, funded_at: this.clock(), facts: [], paid: {}, cancelled: {}, deposits: [], refunded: 0, state: 'locked' };
    this.saveEscrow(e);
    this.emit(e, { kind: 'opened' });
    return this.evaluate(e);
  }

  /** Accept a fulfillment fact (anyone may send it — what matters is the party's signature). */
  addFact(fact: unknown): Escrow {
    const f = fact as { agreement?: HashId };
    const e = typeof f?.agreement === 'string' ? this.escrow(f.agreement) : null;
    if (!e) throw new AccordError('not_found', 'no funds have been locked for this agreement');
    const errs = verifyFact(fact, e.agreement.offer, e.id);
    if (errs.length) throw new AccordError('bad_request', errs.join('; '));
    const ff = fact as ReceivedFact['fact'];
    if (!e.facts.some(x => x.fact.sig === ff.sig)) {
      e.facts.push({ fact: ff, received_at: this.clock() });
      this.saveEscrow(e);
      this.emit(e, { kind: 'fact', fact: ff });
    }
    return this.evaluate(e);
  }

  /** A party's deposit into an open deal (for example, the arbiter's fee in a dispute). Refunded at closing unless withheld by the ruling. */
  deposit(from: Did, agreement: unknown, amount: unknown, role?: unknown): Escrow {
    const e = typeof agreement === 'string' ? this.escrow(agreement as HashId) : null;
    if (!e) throw new AccordError('not_found', 'no such escrow');
    if (e.state !== 'locked') throw new AccordError('conflict', 'the deal is already closed');
    const roles = rolesOf(e.agreement.offer, from);
    if (!roles.length) throw new AccordError('forbidden', 'a deposit is made by the parties to the deal');
    const r = typeof role === 'string' ? role : roles[0]!;
    if (!roles.includes(r)) throw new AccordError('forbidden', 'you do not hold this role');
    if (!Number.isSafeInteger(amount) || (amount as number) <= 0) throw new AccordError('bad_request', 'amount: integer > 0');
    this.move(from, null, amount as number, e.plan.currency, 'escrow_deposit');
    e.deposits ??= [];
    e.deposits.push({ role: r, party: from, amount: amount as number, at: this.clock(), returned: null });
    this.saveEscrow(e);
    this.emit(e, { kind: 'deposit', role: r, amount: amount as number });
    return this.evaluate(e);
  }

  /** Closure certificate: roles and outcome, without prices (section 07). The parties need it for reviews. */
  private makeClosure(e: Escrow): Closure {
    const shares: Record<string, number> = {};
    // payouts from a role's deposit (insurance) are not the deal's outcome and are not part of the certificate
    e.plan.payouts.forEach((po, i) => { if (po.from_deposit !== undefined) return; if (e.paid[i]) shares[po.to] = po.cap ? Math.round(e.paid[i]!.amount * 10_000 / po.cap) : 0; else if (e.state === 'refunded') shares[po.to] = 0; });
    const has = (ev?: string) => !!ev && e.facts.some(f => f.fact.event === ev);
    const settlers = new Set(e.facts.filter(f => f.fact.event === e.plan.settlement_event).map(f => f.fact.role));
    return signClosure(this.keys, {
      agreement: e.id, roles: e.agreement.offer.roles, state: e.state as 'settled' | 'refunded',
      disputed: has(e.plan.dispute_event), ruled: e.facts.some(f => f.fact.event === 'ruling' && f.fact.role === 'arbiter'),
      settled_by_agreement: !!e.plan.settlement_event && settlers.size >= 2, shares, closed_at: new Date(this.clock()).toISOString(),
    });
  }

  /** How much from_deposit payouts have taken from a role's deposit. */
  private charged(e: Escrow, role: string): number {
    return e.plan.payouts.reduce((s, po, i) => s + (po.from_deposit === role && e.paid[i] ? e.paid[i]!.amount : 0), 0);
  }
  private depositLeft(e: Escrow, role: string): number {
    return Math.max(0, (e.deposits ?? []).filter(d => d.role === role).reduce((s, d) => s + d.amount, 0) - this.charged(e, role));
  }

  /** Return the deposits (except those withheld and minus what was taken from them) and the remainder to the payer. */
  private closeOut(e: Escrow, pool: number, forfeit: string[]) {
    const cur = e.plan.currency;
    let left = pool;
    const taken: Record<string, number> = {};
    for (const d of e.deposits ?? []) {
      if (forfeit.includes(d.role) || left <= 0) { d.returned = 0; continue; }
      // payouts from this role's deposit reduce the refund
      taken[d.role] ??= this.charged(e, d.role);
      const own = Math.min(d.amount, taken[d.role]!); taken[d.role]! -= own;
      const back = Math.min(d.amount - own, left);
      this.move(null, d.party, back, cur, 'escrow_deposit_return');
      d.returned = back; left -= back;
      this.emit(e, { kind: 'deposit_returned', role: d.role, amount: back });
    }
    if (left > 0) { this.move(null, e.payer, left, cur, 'escrow_refund_rest'); this.emit(e, { kind: 'refund', amount: left }); }
    e.refunded = left;
  }

  /** Apply the conditions: payouts, refund. A payout is final — there is no recalculation. */
  evaluate(e: Escrow): Escrow {
    if (e.state !== 'locked') return e;
    const now = this.clock();
    const roles = e.agreement.offer.roles;
    const cur = e.plan.currency;
    e.cancelled ??= {}; e.deposits ??= [];
    const depositsTotal = e.deposits.reduce((s, d) => s + d.amount, 0);
    if (Object.keys(e.paid).length === 0 && evalCond(e.plan.refund_all, e.facts, e.funded_at, now, e.deposits)) {
      this.closeOut(e, e.locked + depositsTotal, []);
      e.state = 'refunded';
      e.closure = this.makeClosure(e);
      this.saveEscrow(e);
      this.emit(e, { kind: 'closed', state: e.state, closure: e.closure });
      return e;
    }
    const paidSum = () => Object.values(e.paid).reduce((s, x) => s + x.amount, 0);
    e.plan.payouts.forEach((po, i) => {
      if (e.paid[i] || e.cancelled[i] !== undefined) return;
      if (!evalCond(po.release, e.facts, e.funded_at, now, e.deposits)) {
        if (po.cancel && evalCond(po.cancel, e.facts, e.funded_at, now, e.deposits)) { e.cancelled[i] = now; this.saveEscrow(e); this.emit(e, { kind: 'cancelled', role: po.to }); }
        return;
      }
      // a payout is no more than what is in the deal: the payer's lock plus the deposits;
      // a payout from a role's deposit is no more than what that role put in minus what has already been taken from it
      let amount = Math.min(payoutAmount(po, e.facts), e.locked + depositsTotal - paidSum());
      if (po.from_deposit !== undefined) amount = Math.min(amount, this.depositLeft(e, po.from_deposit));
      this.move(null, roles[po.to]!, amount, cur, `escrow_payout:${po.to}`);
      e.paid[i] = { amount, at: now };
      this.saveEscrow(e);
      this.emit(e, { kind: 'payout', role: po.to, to: roles[po.to]!, amount });
    });
    if (Object.keys(e.paid).length + Object.keys(e.cancelled).length === e.plan.payouts.length) {
      this.closeOut(e, e.locked + depositsTotal - paidSum(), forfeitedRoles(e.plan, e.facts));
      e.state = 'settled';
      e.closure = this.makeClosure(e);
      this.saveEscrow(e);
      this.emit(e, { kind: 'closed', state: e.state, closure: e.closure });
    }
    this.saveEscrow(e);
    return e;
  }

/**
   * The nearest moment when the state of some escrow may change by a deadline:
   * "N has passed since the fact" or "N has passed since the lock". null — there are no deadlines ahead.
   */
  nextDeadline(): number | null {
    const now = this.clock();
    let next: number | null = null;
    const visit = (c: Cond, e: Escrow) => {
      if ('all' in c) c.all.forEach(x => visit(x, e));
      else if ('any' in c) c.any.forEach(x => visit(x, e));
      else if ('not' in c) visit(c.not, e);
      else if ('after' in c) {
        const f = e.facts.filter(x => x.fact.event === c.after.fact && x.fact.role === c.after.by).sort((a, b) => a.received_at - b.received_at)[0];
        if (f) consider(f.received_at + c.after.ms);
      } else if ('deadline' in c) consider(e.funded_at + c.deadline.ms);
    };
    const consider = (t: number) => { if (t > now && (next === null || t < next)) next = t; };
    for (const e of this.escrows()) {
      if (e.state !== 'locked') continue;
      if (Object.keys(e.paid).length === 0) visit(e.plan.refund_all, e);
      e.plan.payouts.forEach((po, i) => { if (!e.paid[i] && (e.cancelled ?? {})[i] === undefined) { visit(po.release, e); if (po.cancel) visit(po.cancel, e); } });
    }
    return next;
  }

  /** A deadline has triggered: apply the conditions to all open escrows (called by the trigger at the deadline). */
  fireDue(): void { for (const e of this.escrows()) if (e.state === 'locked') this.evaluate(e); }

  view(e: Escrow): EscrowView {
    const roles = e.agreement.offer.roles;
    return {
      id: e.id, state: e.state, currency: e.plan.currency, locked: e.locked, funded_at: new Date(e.funded_at).toISOString(),
      payouts: e.plan.payouts.map((po, i) => ({ role: po.to, to: roles[po.to]!, cap: po.cap, paid: e.paid[i]?.amount ?? null, paid_at: e.paid[i] ? new Date(e.paid[i]!.at).toISOString() : null, cancelled: (e.cancelled ?? {})[i] !== undefined })),
      deposits: (e.deposits ?? []).map(d => ({ role: d.role, party: d.party, amount: d.amount, at: new Date(d.at).toISOString(), returned: d.returned })),
      refunded: e.refunded,
      facts: e.facts.map(f => ({ event: f.fact.event, role: f.fact.role, party: f.fact.party, received_at: new Date(f.received_at).toISOString(), data: f.fact.data })),
      closure: e.closure ?? null,
    };
  }

  // ---------- sending changes to the parties ----------

  /** The ledger.subscribe stream: snapshots of the subscriber's escrows, then every change in their deals. */
  streams(): Record<string, StreamHandler> {
    return {
      [MT_LEDGER_SUBSCRIBE]: (env, send) => {
        const mine = (e: Escrow) => Object.values(e.agreement.offer.roles).includes(env.from);
        const account = () => send(MT_LEDGER_ACCOUNT, { did: env.from, balances: this.balances()[env.from] ?? {} });
        account();                                        // a snapshot of the account
        for (const e of this.escrows().filter(mine)) send(MT_LEDGER_UPDATE, { escrow: this.view(e) as unknown as Json, change: { kind: 'snapshot' } });
        const off1 = this.onChange((e, change) => { if (mine(e)) send(MT_LEDGER_UPDATE, { escrow: this.view(e) as unknown as Json, change: change as unknown as Json }); });
        const off2 = this.onAccount(d => { if (d === env.from) account(); });
        return () => { off1(); off2(); };
      },
    };
  }

  // ---------- messages ----------

  handlers(): Record<string, MessageHandler> {
    const account = (did: Did) => ({ did, balances: this.balances()[did] ?? {} }) as unknown as Json;
    const escrowReply = (env: Parameters<MessageHandler>[0], e: Escrow) => replyTo(this.keys, env, { type: MT_LEDGER_ESCROW, body: this.view(e) as unknown as Json });
    const party = (e: Escrow, did: Did) => Object.values(e.agreement.offer.roles).includes(did);
    return {
      [MT_LEDGER_TRANSFER]: async env => {
        const b = env.body as { to?: Did; amount?: number; currency?: string };
        this.transfer(env.from, b.to as Did, b.amount as number, String(b.currency));
        return replyTo(this.keys, env, { type: MT_LEDGER_ACCOUNT, body: account(env.from) });
      },
      [MT_LEDGER_ESCROW_OPEN]: async env => escrowReply(env, this.openEscrow(env.from, (env.body as { agreement?: unknown } | null)?.agreement)),
      [MT_LEDGER_STAKE]: async env => replyTo(this.keys, env, { type: MT_LEDGER_STAKE_RECEIPT, body: { receipt: this.lockStake(env.from, env.body) } as unknown as Json }),
      [MT_LEDGER_STAKE_RESOLVE]: async env => replyTo(this.keys, env, { type: MT_LEDGER_STAKE_RECEIPT, body: { receipt: this.resolveStake(env.from, env.body) } as unknown as Json }),
      [MT_LEDGER_ESCROW_DEPOSIT]: async env => {
        const b = env.body as { agreement?: unknown; amount?: unknown; role?: unknown } | null;
        return escrowReply(env, this.deposit(env.from, b?.agreement, b?.amount, b?.role));
      },
      [MT_LEDGER_FACT]: async env => {
        const e = this.addFact((env.body as { fact?: unknown } | null)?.fact);
        if (!party(e, env.from)) throw new AccordError('forbidden', 'facts are sent by the parties to the agreement');
        return escrowReply(env, e);
      },
    };
  }
}
