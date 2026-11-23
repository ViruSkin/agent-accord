// Симулятор сети расчётов AOX: счета, эскроу по соглашению, выплаты по фактам исполнения. spec: 05, ADR 0004
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createKeyFile, loadKeyFile, replyTo, AoxError, verifyAgreement, planErrors, planTotal, verifyFact, evalCond, payoutAmount, isDid,
  MT_LEDGER_TRANSFER, MT_LEDGER_ESCROW_OPEN, MT_LEDGER_FACT, MT_LEDGER_ACCOUNT, MT_LEDGER_ESCROW,
  type KeyPair, type Did, type HashId, type Json, type MessageHandler, type Agreement, type EscrowPlan, type ReceivedFact, type EscrowView, type EscrowState, type Cond, type EscrowChange, type StreamHandler,
  MT_LEDGER_SUBSCRIBE, MT_LEDGER_UPDATE,
} from 'aox-core';

type Balances = Record<string, Record<string, number>>; // did → валюта → сумма

export interface Escrow {
  id: HashId;
  agreement: Agreement;
  plan: EscrowPlan;
  payer: Did;
  locked: number;
  funded_at: number;
  facts: ReceivedFact[];
  paid: Record<string, { amount: number; at: number }>; // индекс выплаты → сумма и время
  refunded: number;
  state: EscrowState;
}

const fname = (id: string) => id.replace(':', '-');

export class Ledger {
  private listeners = new Set<(e: Escrow, change: EscrowChange) => void>();
  private accountListeners = new Set<(did: Did) => void>();
  /** Изменение баланса счёта — в момент движения средств. */
  onAccount(fn: (did: Did) => void): () => void { this.accountListeners.add(fn); return () => this.accountListeners.delete(fn); }
  private constructor(readonly dir: string, readonly keys: KeyPair, private readonly clock: () => number) {}

  /** Каждое изменение эскроу — в момент, когда оно произошло. Возвращает отписку. */
  onChange(fn: (e: Escrow, change: EscrowChange) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private emit(e: Escrow, change: EscrowChange) { for (const fn of this.listeners) { try { fn(e, change); } catch { /* подписчик не ломает леджер */ } } }

  static paths(dir: string) {
    return { keys: join(dir, 'keys.json'), accounts: join(dir, 'accounts.json'), escrows: join(dir, 'escrows'), ops: join(dir, 'ops.jsonl') };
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

  // ---------- счета ----------

  balances(): Balances { return JSON.parse(readFileSync(Ledger.paths(this.dir).accounts, 'utf8')) as Balances; }
  balance(did: Did, currency: string): number { return this.balances()[did]?.[currency] ?? 0; }
  private saveBalances(b: Balances) { writeFileSync(Ledger.paths(this.dir).accounts, JSON.stringify(b, null, 2) + '\n'); }
  private op(o: Record<string, Json>) { appendFileSync(Ledger.paths(this.dir).ops, JSON.stringify({ at: new Date(this.clock()).toISOString(), ...o }) + '\n'); }

  private move(from: Did | null, to: Did | null, amount: number, currency: string, why: string) {
    if (!Number.isSafeInteger(amount) || amount < 0) throw new AoxError('bad_request', 'сумма: целое ≥ 0');
    const b = this.balances();
    if (from) {
      const have = b[from]?.[currency] ?? 0;
      if (have < amount) throw new AoxError('insufficient_funds', `недостаточно средств: есть ${have}, нужно ${amount} ${currency}`);
      (b[from] ??= {})[currency] = have - amount;
    }
    if (to) (b[to] ??= {})[currency] = (b[to]?.[currency] ?? 0) + amount;
    this.saveBalances(b);
    this.op({ op: why, from, to, amount, currency });
    for (const d of [from, to]) if (d) for (const fn of this.accountListeners) { try { fn(d); } catch { /* */ } }
  }

  /** Выпуск средств — только оператор симулятора (в концепте нет настоящих денег). */
  mint(to: Did, amount: number, currency: string) { if (!isDid(to)) throw new Error('did'); this.move(null, to, amount, currency, 'mint'); }
  transfer(from: Did, to: Did, amount: number, currency: string) { if (!isDid(to)) throw new AoxError('bad_request', 'to: did'); this.move(from, to, amount, currency, 'transfer'); }

  // ---------- эскроу ----------

  private ePath(id: string) { return join(Ledger.paths(this.dir).escrows, `${fname(id)}.json`); }
  escrow(id: HashId): Escrow | null { return existsSync(this.ePath(id)) ? JSON.parse(readFileSync(this.ePath(id), 'utf8')) as Escrow : null; }
  escrows(): Escrow[] { const d = Ledger.paths(this.dir).escrows; return readdirSync(d).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(join(d, f), 'utf8')) as Escrow); }
  private saveEscrow(e: Escrow) { writeFileSync(this.ePath(e.id), JSON.stringify(e, null, 2) + '\n'); }

  /** Плательщик блокирует сумму по заключённому соглашению. */
  openEscrow(from: Did, agreement: unknown): Escrow {
    const v = verifyAgreement(agreement);
    if (!v.ok) throw new AoxError('bad_request', v.errors.join('; '));
    if (!v.complete) throw new AoxError('bad_request', 'соглашение не заключено: подписали не все');
    const plan = (v.offer.terms as { payment?: unknown } | null)?.payment as EscrowPlan;
    const pe = planErrors(plan, v.offer);
    if (pe.length) throw new AoxError('bad_request', `план оплаты: ${pe.join('; ')}`);
    if (plan.ledger !== this.did) throw new AoxError('bad_request', 'план оплаты указывает другой леджер');
    const payer = v.offer.roles[plan.payer]!;
    if (payer !== from) throw new AoxError('forbidden', 'блокирует средства плательщик по соглашению');
    if (this.escrow(v.id)) throw new AoxError('conflict', 'по этому соглашению средства уже заблокированы');
    const total = planTotal(plan);
    this.move(payer, null, total, plan.currency, 'escrow_lock');
    const e: Escrow = { id: v.id, agreement: agreement as Agreement, plan, payer, locked: total, funded_at: this.clock(), facts: [], paid: {}, refunded: 0, state: 'locked' };
    this.saveEscrow(e);
    this.emit(e, { kind: 'opened' });
    return this.evaluate(e);
  }

  /** Принять факт исполнения (прислать может кто угодно — важна подпись стороны). */
  addFact(fact: unknown): Escrow {
    const f = fact as { agreement?: HashId };
    const e = typeof f?.agreement === 'string' ? this.escrow(f.agreement) : null;
    if (!e) throw new AoxError('not_found', 'по этому соглашению средства не блокировались');
    const errs = verifyFact(fact, e.agreement.offer, e.id);
    if (errs.length) throw new AoxError('bad_request', errs.join('; '));
    const ff = fact as ReceivedFact['fact'];
    if (!e.facts.some(x => x.fact.sig === ff.sig)) {
      e.facts.push({ fact: ff, received_at: this.clock() });
      this.saveEscrow(e);
      this.emit(e, { kind: 'fact', fact: ff });
    }
    return this.evaluate(e);
  }

  /** Применить условия: выплаты, возврат. Выплата окончательна — пересчёта нет. */
  evaluate(e: Escrow): Escrow {
    if (e.state !== 'locked') return e;
    const now = this.clock();
    const roles = e.agreement.offer.roles;
    const cur = e.plan.currency;
    if (Object.keys(e.paid).length === 0 && evalCond(e.plan.refund_all, e.facts, e.funded_at, now)) {
      this.move(null, e.payer, e.locked, cur, 'escrow_refund_all');
      e.refunded = e.locked; e.state = 'refunded';
      this.saveEscrow(e);
      this.emit(e, { kind: 'refund', amount: e.locked });
      this.emit(e, { kind: 'closed', state: e.state });
      return e;
    }
    e.plan.payouts.forEach((po, i) => {
      if (e.paid[i] || !evalCond(po.release, e.facts, e.funded_at, now)) return;
      const amount = payoutAmount(po, e.facts);
      this.move(null, roles[po.to]!, amount, cur, `escrow_payout:${po.to}`);
      e.paid[i] = { amount, at: now };
      this.saveEscrow(e);
      this.emit(e, { kind: 'payout', role: po.to, to: roles[po.to]!, amount });
    });
    if (Object.keys(e.paid).length === e.plan.payouts.length) {
      const left = e.locked - Object.values(e.paid).reduce((s, x) => s + x.amount, 0);
      if (left > 0) this.move(null, e.payer, left, cur, 'escrow_refund_rest');
      e.refunded = left; e.state = 'settled';
      this.saveEscrow(e);
      if (left > 0) this.emit(e, { kind: 'refund', amount: left });
      this.emit(e, { kind: 'closed', state: e.state });
    }
    this.saveEscrow(e);
    return e;
  }

/**
   * Ближайший момент, когда по сроку может измениться состояние какого-то эскроу:
   * «прошло N после факта» или «прошло N после блокировки». null — сроков впереди нет.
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
      e.plan.payouts.forEach((po, i) => { if (!e.paid[i]) visit(po.release, e); });
    }
    return next;
  }

  /** Сработал срок: применить условия ко всем открытым эскроу (вызывается триггером в момент срока). */
  fireDue(): void { for (const e of this.escrows()) if (e.state === 'locked') this.evaluate(e); }

  view(e: Escrow): EscrowView {
    const roles = e.agreement.offer.roles;
    return {
      id: e.id, state: e.state, currency: e.plan.currency, locked: e.locked, funded_at: new Date(e.funded_at).toISOString(),
      payouts: e.plan.payouts.map((po, i) => ({ role: po.to, to: roles[po.to]!, cap: po.cap, paid: e.paid[i]?.amount ?? null, paid_at: e.paid[i] ? new Date(e.paid[i]!.at).toISOString() : null })),
      refunded: e.refunded,
      facts: e.facts.map(f => ({ event: f.fact.event, role: f.fact.role, party: f.fact.party, received_at: new Date(f.received_at).toISOString(), data: f.fact.data })),
    };
  }

  // ---------- рассылка изменений сторонам ----------

  /** Поток ledger.subscribe: снимки эскроу подписчика, затем каждое изменение по его сделкам. */
  streams(): Record<string, StreamHandler> {
    return {
      [MT_LEDGER_SUBSCRIBE]: (env, send) => {
        const mine = (e: Escrow) => Object.values(e.agreement.offer.roles).includes(env.from);
        const account = () => send(MT_LEDGER_ACCOUNT, { did: env.from, balances: this.balances()[env.from] ?? {} });
        account();                                        // снимок счёта
        for (const e of this.escrows().filter(mine)) send(MT_LEDGER_UPDATE, { escrow: this.view(e) as unknown as Json, change: { kind: 'snapshot' } });
        const off1 = this.onChange((e, change) => { if (mine(e)) send(MT_LEDGER_UPDATE, { escrow: this.view(e) as unknown as Json, change: change as unknown as Json }); });
        const off2 = this.onAccount(d => { if (d === env.from) account(); });
        return () => { off1(); off2(); };
      },
    };
  }

  // ---------- сообщения ----------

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
      [MT_LEDGER_FACT]: async env => {
        const e = this.addFact((env.body as { fact?: unknown } | null)?.fact);
        if (!party(e, env.from)) throw new AoxError('forbidden', 'факты присылают стороны соглашения');
        return escrowReply(env, e);
      },
    };
  }
}
