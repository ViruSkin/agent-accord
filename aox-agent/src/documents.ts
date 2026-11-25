// Документы у владельца (ADR 0014): то, что выдали агенту его человека (записи медкарты, рецепты, талоны…).
// Хранятся у агента; показываются выборочно по полям; формат — схема выдавшего, агенту он не нужен.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { presentDocument, verifyDocument, type HeldDocument, type DocumentPresentation, type Json } from 'aox-core';

export class DocumentWallet {
  constructor(private readonly file: string, private readonly holder: string) {}
  list(type?: string): HeldDocument[] {
    const all = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) as HeldDocument[] : [];
    return type ? all.filter(h => h.document.type === type) : all;
  }
  get(id: string): HeldDocument | null { return this.list().find(h => h.document.id === id) ?? null; }
  /** Принять документы: только свои и с верными подписями; повторы пропускаются. Возвращает, сколько новых. */
  add(docs: HeldDocument[]): number {
    const have = this.list(), ids = new Set(have.map(h => h.document.id));
    let n = 0;
    for (const h of docs) {
      if (ids.has(h.document.id) || h.document.holder !== this.holder || !verifyDocument(h.document).ok) continue;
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
  /** Поля документа целиком — для своего человека. */
  fields(id: string): Record<string, Json> { return Object.fromEntries((this.get(id)?.disclosures ?? []).map(d => [d.name, d.value])); }
}
