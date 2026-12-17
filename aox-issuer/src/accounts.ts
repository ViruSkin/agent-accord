// Счета клиентов в национальной валюте — учёт самого банка, вне сети AOX (spec 12 §Счёт у эмитента, ADR 0102).
// Фреймворк не знает, как банк ведёт счета: он вызывает списание и зачисление через этот интерфейс.
import type { Did } from 'aox-core';

export interface Accounts {
  /** Списать с счёта клиента; false — счёта нет или на нём не хватает. ref — операция банка (для выписки). */
  debit(holder: Did, amount: number, currency: string, ref: string): Promise<boolean> | boolean;
  /** Зачислить на счёт клиента (вывод из сети или возврат неудавшегося выпуска). */
  credit(holder: Did, amount: number, currency: string, ref: string): Promise<void> | void;
}

/** Счета в памяти: для примеров и тестов. Настоящий банк подключает свой учёт. */
export class MemoryAccounts implements Accounts {
  private m = new Map<string, number>();
  readonly statement: { holder: Did; amount: number; currency: string; ref: string }[] = [];
  private k = (holder: Did, currency: string) => holder + ' ' + currency;
  private listeners = new Set<(holder: Did, currency: string, balance: number) => void>();
  /** Изменения остатков — в момент изменения (для выписки клиенту, экрана демонстрации). */
  listen(fn: (holder: Did, currency: string, balance: number) => void): () => void { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  private changed(holder: Did, currency: string) { const b = this.m.get(this.k(holder, currency))!; for (const fn of this.listeners) { try { fn(holder, currency, b); } catch { /* */ } } }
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
    if (!this.m.has(k)) throw new Error('у клиента нет счёта в этой валюте');
    this.m.set(k, this.m.get(k)! + amount);
    this.statement.push({ holder, amount, currency, ref });
    this.changed(holder, currency);
  }
}
