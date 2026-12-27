// Документы у владельца (ADR 0014): то, что выдали агенту его человека (записи медкарты, рецепты, талоны…).
// Хранятся у агента; показываются выборочно по полям; формат — схема выдавшего, агенту он не нужен.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { presentDocument, verifyDocument, type HeldDocument, type DocumentPresentation, type Json } from 'accord-core';

export class DocumentWallet {
  /** holders — кем мы можем быть владельцем: did агента и одноразовые ключи передаваемых документов. */
  constructor(private readonly file: string, private readonly holders: () => Set<string>) {}
  list(type?: string): HeldDocument[] {
    const all = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) as HeldDocument[] : [];
    return type ? all.filter(h => h.document.type === type) : all;
  }
  get(id: string): HeldDocument | null { return this.list().find(h => h.document.id === id) ?? null; }
  private goneFile() { return this.file.replace(/\.json$/, '') + '.gone.json'; }
  /** Документы, которые мы отдали: заново их не принимаем. */
  private gone(): Set<string> { return new Set(existsSync(this.goneFile()) ? JSON.parse(readFileSync(this.goneFile(), 'utf8')) as string[] : []); }
  /**
   * Принять документы: только свои (выданы нам) и с верными подписями; повторы и отданные пропускаются. transferred —
   * переданный нам документ: владельца проверили по сети, выдан он был не нам. Возвращает, сколько новых.
   */
  add(docs: HeldDocument[], o: { transferred?: boolean } = {}): number {
    const have = this.list(), ids = new Set(have.map(h => h.document.id)), gone = this.gone();
    let n = 0;
    for (const h of docs) {
      if (ids.has(h.document.id) || gone.has(h.document.id) || (!o.transferred && !this.holders().has(h.document.holder)) || !verifyDocument(h.document).ok) continue;
      have.push(h); ids.add(h.document.id); n++;
    }
    writeFileSync(this.file, JSON.stringify(have));
    return n;
  }
  /** Что показать проверяющему: документ и только эти поля. */
  present(id: string, fields: string[]): DocumentPresentation {
    const h = this.get(id);
    if (!h) throw new Error('нет такого документа');
    return presentDocument(h, fields);
  }
  /** Убрать документ (передан другому). */
  remove(id: string) {
    writeFileSync(this.file, JSON.stringify(this.list().filter(h => h.document.id !== id)));
    writeFileSync(this.goneFile(), JSON.stringify([...this.gone(), id]));
  }
  /** Поля документа целиком — для своего человека. */
  fields(id: string): Record<string, Json> { return Object.fromEntries((this.get(id)?.disclosures ?? []).map(d => [d.name, d.value])); }
}
