// Счета клиентов в национальной валюте — учёт самого банка, вне сети Accord (spec 12 §Счёт у эмитента, ADR 0102).
// Фреймворк не знает, как банк ведёт счета: он вызывает списание и зачисление через этот интерфейс.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { Did } from 'accord-core';

export interface Accounts {
  /** Списать с счёта клиента; false — счёта нет или на нём не хватает. ref — операция банка (для выписки). */
  debit(holder: Did, amount: number, currency: string, ref: string): Promise<boolean> | boolean;
  /** Зачислить на счёт клиента (вывод из сети или возврат неудавшегося выпуска). */
  credit(holder: Did, amount: number, currency: string, ref: string): Promise<void> | void;
}

/** Счета в памяти: для примеров и тестов. Настоящий банк подключает свой учёт. */
export class MemoryAccounts implements Accounts {
  protected m = new Map<string, number>();
  readonly statement: { holder: Did; amount: number; currency: string; ref: string }[] = [];
  private k = (holder: Did, currency: string) => holder + ' ' + currency;
  private listeners = new Set<(holder: Did, currency: string, balance: number) => void>();
  /** Изменения остатков — в момент изменения (для выписки клиенту, экрана демонстрации). */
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
    if (!this.m.has(k)) throw new Error('у клиента нет счёта в этой валюте');
    this.m.set(k, this.m.get(k)! + amount);
    this.statement.push({ holder, amount, currency, ref });
    this.changed(holder, currency);
  }
}

/** Счета в файле: для службы банка в локальной сети. Запись — целиком, через временный файл, после каждого изменения. */
export class FileAccounts extends MemoryAccounts {
  constructor(private readonly file: string) {
    super();
    if (!existsSync(file)) return;
    const j = JSON.parse(readFileSync(file, 'utf8')) as { balances: Record<string, number>; statement: MemoryAccounts['statement'] };
    for (const [k, v] of Object.entries(j.balances)) this.m.set(k, v);
    this.statement.push(...j.statement);
  }
  /** Счета с остатками: holder, валюта, остаток. */
  list(): { holder: Did; currency: string; balance: number }[] {
    return [...this.m].map(([k, balance]) => { const [holder, currency] = k.split(' ') as [Did, string]; return { holder, currency, balance }; });
  }
  protected override changed(holder: Did, currency: string) {
    writeFileSync(this.file + '.tmp', JSON.stringify({ balances: Object.fromEntries(this.m), statement: this.statement }, null, 2) + '\n', { mode: 0o600 });
    renameSync(this.file + '.tmp', this.file);
    super.changed(holder, currency);
  }
}
