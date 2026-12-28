// Client accounts in national currency — the bank's own books, outside the Accord network (spec 12 §Issuer account, ADR 0102).
// The framework does not know how the bank keeps accounts: it calls debit and credit through this interface.
import { readJson, withFileLock, writeJson, type Did } from 'accord-core';

/** The bank repeats an operation after a crash with the same ref: debit and credit MUST be idempotent by ref. */
export interface Accounts {
  /** Debit the client's account; false — no such account or not enough money in it. ref — the bank's operation (for the statement). */
  debit(holder: Did, amount: number, currency: string, ref: string): Promise<boolean> | boolean;
  /** Credit the client's account (a cash-out from the network or the return of a failed mint). */
  credit(holder: Did, amount: number, currency: string, ref: string): Promise<void> | void;
  /** Whether the operation with this ref is already in the books. */
  has(ref: string): Promise<boolean> | boolean;
}

/** Accounts in memory: for examples and tests. A real bank plugs in its own books. */
export class MemoryAccounts implements Accounts {
  protected m = new Map<string, number>();
  readonly statement: { holder: Did; amount: number; currency: string; ref: string }[] = [];
  private refs = new Set<string>();
  private k = (holder: Did, currency: string) => holder + ' ' + currency;
  private listeners = new Set<(holder: Did, currency: string, balance: number) => void>();
  /** Balance changes, at the moment of change (for the client's statement and the demo screen). */
  listen(fn: (holder: Did, currency: string, balance: number) => void): () => void { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  protected changed(holder: Did, currency: string) { const b = this.m.get(this.k(holder, currency))!; for (const fn of this.listeners) { try { fn(holder, currency, b); } catch { /* */ } } }
  /** Every change of the books goes through here. */
  protected change<T>(fn: () => T): T { return fn(); }
  open(holder: Did, currency: string, amount = 0) {
    this.change(() => { this.m.set(this.k(holder, currency), (this.m.get(this.k(holder, currency)) ?? 0) + amount); });
    this.changed(holder, currency);
  }
  balance(holder: Did, currency: string): number | null { return this.m.get(this.k(holder, currency)) ?? null; }
  has(ref: string) { return this.refs.has(ref); }
  debit(holder: Did, amount: number, currency: string, ref: string) {
    const r = this.change(() => {
      const k = this.k(holder, currency), b = this.m.get(k);
      if (this.refs.has(ref)) return 'repeat';
      if (b === undefined || b < amount) return 'refused';
      this.m.set(k, b - amount);
      this.record({ holder, amount: -amount, currency, ref });
      return 'done';
    });
    if (r === 'done') this.changed(holder, currency);
    return r !== 'refused';
  }
  credit(holder: Did, amount: number, currency: string, ref: string) {
    const done = this.change(() => {
      const k = this.k(holder, currency);
      if (this.refs.has(ref)) return false;
      if (!this.m.has(k)) throw new Error('the client has no account in this currency');
      this.m.set(k, this.m.get(k)! + amount);
      this.record({ holder, amount, currency, ref });
      return true;
    });
    if (done) this.changed(holder, currency);
  }
  protected record(e: MemoryAccounts['statement'][number]) { this.statement.push(e); this.refs.add(e.ref); }
}

/**
 * Accounts in a file: for a bank service on a local network. Every change re-reads the file and replaces it whole under a lock:
 * the command line may open or credit an account while the service is running.
 */
export class FileAccounts extends MemoryAccounts {
  constructor(private readonly file: string) { super(); this.load(); }
  private load() {
    const j = readJson<{ balances: Record<string, number>; statement: MemoryAccounts['statement'] }>(this.file, { balances: {}, statement: [] });
    this.m = new Map(Object.entries(j.balances));
    // the statement only grows: what is already here stays the same
    for (const e of j.statement.slice(this.statement.length)) this.record(e);
  }
  /** Accounts with balances: holder, currency, balance. */
  list(): { holder: Did; currency: string; balance: number }[] {
    return [...this.m].map(([k, balance]) => { const [holder, currency] = k.split(' ') as [Did, string]; return { holder, currency, balance }; });
  }
  protected override change<T>(fn: () => T): T {
    return withFileLock(this.file, () => {
      this.load();
      const r = fn();
      writeJson(this.file, { balances: Object.fromEntries(this.m), statement: this.statement });
      return r;
    });
  }
}
