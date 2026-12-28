// Client accounts in national currency — the bank's own books, outside the Accord network (spec 12 §Issuer account, ADR 0102).
// The framework does not know how the bank keeps accounts: it calls debit and credit through this interface.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { Did } from 'accord-core';

export interface Accounts {
  /** Debit the client's account; false — no such account or not enough money in it. ref — the bank's operation (for the statement). */
  debit(holder: Did, amount: number, currency: string, ref: string): Promise<boolean> | boolean;
  /** Credit the client's account (a cash-out from the network or the return of a failed mint). */
  credit(holder: Did, amount: number, currency: string, ref: string): Promise<void> | void;
}

/** Accounts in memory: for examples and tests. A real bank plugs in its own books. */
export class MemoryAccounts implements Accounts {
  protected m = new Map<string, number>();
  readonly statement: { holder: Did; amount: number; currency: string; ref: string }[] = [];
  private k = (holder: Did, currency: string) => holder + ' ' + currency;
  private listeners = new Set<(holder: Did, currency: string, balance: number) => void>();
  /** Balance changes, at the moment of change (for the client's statement and the demo screen). */
  listen(fn: (holder: Did, currency: string, balance: number) => void): () => void { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  protected changed(holder: Did, currency: string) { const b = this.m.get(this.k(holder, currency))!; for (const fn of this.listeners) { try { fn(holder, currency, b); } catch { /* */ } } }
  open(holder: Did, currency: string, amount = 0) { this.m.set(this.k(holder, currency), (this.m.get(this.k(holder, currency)) ?? 0) + amount); this.changed(holder, currency); }
  balance(holder: Did, currency: string): number | null { return this.m.get(this.k(holder, currency)) ?? null; }
  debit(holder: Did, amount: number, currency: string, ref: string) {
    const b = this.m.get(this.k(holder, currency));
    if (b === undefined || b < amount) return false;
    this.m.set(this.k(holder, currency), b - amount);
    this.statement.push({ holder, amount: -amount, currency, ref });
    this.changed(holder, currency);
    return true;
  }
  credit(holder: Did, amount: number, currency: string, ref: string) {
    const k = this.k(holder, currency);
    if (!this.m.has(k)) throw new Error('the client has no account in this currency');
    this.m.set(k, this.m.get(k)! + amount);
    this.statement.push({ holder, amount, currency, ref });
    this.changed(holder, currency);
  }
}

/** Accounts in a file: for a bank service on a local network. Written whole, through a temporary file, after every change. */
export class FileAccounts extends MemoryAccounts {
  constructor(private readonly file: string) {
    super();
    if (!existsSync(file)) return;
    const j = JSON.parse(readFileSync(file, 'utf8')) as { balances: Record<string, number>; statement: MemoryAccounts['statement'] };
    for (const [k, v] of Object.entries(j.balances)) this.m.set(k, v);
    this.statement.push(...j.statement);
  }
  /** Accounts with balances: holder, currency, balance. */
  list(): { holder: Did; currency: string; balance: number }[] {
    return [...this.m].map(([k, balance]) => { const [holder, currency] = k.split(' ') as [Did, string]; return { holder, currency, balance }; });
  }
  protected override changed(holder: Did, currency: string) {
    writeFileSync(this.file + '.tmp', JSON.stringify({ balances: Object.fromEntries(this.m), statement: this.statement }, null, 2) + '\n', { mode: 0o600 });
    renameSync(this.file + '.tmp', this.file);
    super.changed(holder, currency);
  }
}
