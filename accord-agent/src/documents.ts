// Holder documents (ADR 0014): what the agent's person has been issued (health card records, prescriptions, referrals…).
// Kept by the agent; shown selectively by field; the format is the issuer's schema, which the agent does not need.
import { existsSync, readFileSync } from 'node:fs';
import { disclosureDigest, presentDocument, verifyDocument, writeJson, type HeldDocument, type DocumentPresentation, type Json } from 'accord-core';

/** The signatures cover the digests, not the fields next to the document: a field with a changed value or a repeated name is not from it. */
function fieldsFrom(h: HeldDocument): boolean {
  if (!Array.isArray(h.disclosures)) return false;
  const digests = new Set(h.document.digests as string[]);
  return new Set(h.disclosures.map(d => d.name)).size === h.disclosures.length && h.disclosures.every(d => digests.has(disclosureDigest(d)));
}

export class DocumentWallet {
  /** holders — who we can be as the holder: the agent's did and the one-time keys of transferable documents. */
  constructor(private readonly file: string, private readonly holders: () => Set<string>) {}
  list(type?: string): HeldDocument[] {
    const all = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) as HeldDocument[] : [];
    return type ? all.filter(h => h.document.type === type) : all;
  }
  get(id: string): HeldDocument | null { return this.list().find(h => h.document.id === id) ?? null; }
  private goneFile() { return this.file.replace(/\.json$/, '') + '.gone.json'; }
  /** Documents we have given away: we do not accept them again. */
  private gone(): Set<string> { return new Set(existsSync(this.goneFile()) ? JSON.parse(readFileSync(this.goneFile(), 'utf8')) as string[] : []); }
  /**
   * Accept documents: only our own (issued to us), with valid signatures and with fields that are really from the document; duplicates and given-away ones are skipped. transferred —
   * a document transferred to us: its holder was checked against the network, and it was not issued to us. Returns the number of new ones.
   */
  add(docs: HeldDocument[], o: { transferred?: boolean } = {}): number {
    const have = this.list(), ids = new Set(have.map(h => h.document.id)), gone = this.gone();
    let n = 0;
    for (const h of docs) {
      if (ids.has(h.document.id) || gone.has(h.document.id) || (!o.transferred && !this.holders().has(h.document.holder)) || !verifyDocument(h.document).ok || !fieldsFrom(h)) continue;
      have.push(h); ids.add(h.document.id); n++;
    }
    writeJson(this.file, have);
    return n;
  }
  /** What to show to a checker: the document and only these fields. */
  present(id: string, fields: string[]): DocumentPresentation {
    const h = this.get(id);
    if (!h) throw new Error('no such document');
    return presentDocument(h, fields);
  }
  /** Remove a document (transferred to someone else). */
  remove(id: string) {
    writeJson(this.file, this.list().filter(h => h.document.id !== id));
    writeJson(this.goneFile(), [...this.gone(), id]);
  }
  /** All fields of the document, for the agent's own person. */
  fields(id: string): Record<string, Json> { return Object.fromEntries((this.get(id)?.disclosures ?? []).map(d => [d.name, d.value])); }
}
