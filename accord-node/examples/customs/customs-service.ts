// Example of a customs node (ADR 0048, profile customs/v0): the declaration is the shop's invoice (a document, the holder is the buyer),
// the duty follows an open tariff; below the threshold the release is immediate, otherwise after the duty is paid into escrow. The release is a customs
// document for the buyer: the buyer shows it to the shop, and the shop sends the goods across the border.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { seal, AccordError, verifyDocumentPresentation, draftDocument, signDocument, selectDisclosures, replyTo, documentDigest, offerId,
  MT_DOCUMENT_FETCH, MT_DOCUMENTS, type Did, type Json, type HashId, type TrustView, type MessageHandler, type HeldDocument, writeJson } from 'accord-core';
import { sameJson } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, CUSTOMS_CLAIM, INVOICE, RELEASE, dutyOf, customsPlan, samePlan, type Tariff, type InvoiceFields, type CustomsQuoteTerms } from './profile.ts';

export interface CustomsOptions { country: string; tariff: Tariff; term_ms: number; chains: Did[]; view: () => TrustView; log?: (s: string) => void }
interface Declaration { importer: Did; invoice: string; order: string; duty: number; released?: string }

export class Customs {
  constructor(readonly node: Node, readonly opts: CustomsOptions) { mkdirSync(this.dir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dir() { return join(this.node.dir, 'customs'); }
  private file(n: string) { return join(this.dir, n); }
  private decl(id: string): Declaration | null { const p = this.file(`${id.replace(':', '-')}.json`); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as Declaration : null; }
  private saveDecl(id: string, d: Declaration) { writeJson(this.file(`${id.replace(':', '-')}.json`), d); }
  private released(): HeldDocument[] { const p = this.file('released.json'); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as HeldDocument[] : []; }
  private passport() {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new AccordError('internal', 'customs has no passport');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization', CUSTOMS_CLAIM]) };
  }
  /** Release: a document for the buyer — invoice digest, deal, country, duty. */
  private release(d: Declaration): HeldDocument {
    const c = draftDocument({ type: RELEASE, holder: d.importer, ttlMs: 90 * 86_400_000,
      fields: { invoice: d.invoice, order: d.order, country: this.opts.country, duty: { amount: d.duty, currency: this.opts.tariff.currency } } });
    const held: HeldDocument = { document: signDocument(this.node.keys, c.document), disclosures: c.disclosures, signers: [this.passport()] };
    writeJson(this.file('released.json'), [...this.released(), held]);
    return held;
  }
  /** The invoice from the declaration: signed by an organization, the holder is the declarant, all invoice fields. */
  private invoice(raw: unknown, importer: Did) {
    const v = verifyDocumentPresentation(raw, importer, this.opts.view());
    if (!v.ok) throw new AccordError('forbidden', `invoice: ${v.errors.join('; ')}`);
    if (v.document.type !== INVOICE || !v.signers.some(s => s.kind === 'organization')) throw new AccordError('forbidden', 'an invoice from a seller organization is required');
    const f = v.fields as unknown as InvoiceFields;
    if (!Array.isArray(f.items) || !f.total || typeof f.order !== 'string') throw new AccordError('forbidden', 'the invoice must have lines, a total and a deal');
    if (f.items.reduce((s, l) => s + l.value, 0) !== f.total.amount) throw new AccordError('forbidden', 'the invoice total does not equal the sum of the lines');
    return { fields: f, digest: documentDigest(v.document) };
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const { fields, digest } = this.invoice((req.body as { invoice?: unknown } | null)?.invoice, req.from);
        const duty = dutyOf(this.opts.tariff, fields);
        const d: Declaration = { importer: req.from, invoice: digest, order: fields.order, duty };
        const terms: CustomsQuoteTerms = { invoice: digest, duty: { amount: duty, currency: this.opts.tariff.currency }, tariff: this.opts.tariff, term_ms: this.opts.term_ms,
          credential: this.passport(), deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        // below the threshold — no duty: the release is immediate, in the quote, for the buyer only
        if (duty === 0) { terms.release = await seal(this.release(d) as unknown as Json, [req.from]) as unknown as Json; this.opts.log?.('parcel below the threshold — released'); }
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 30 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (Object.keys(offer.roles).sort().join(',') !== 'customs,importer' || offer.roles.customs !== this.did) throw new AccordError('forbidden', 'roles: importer and customs');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'our quote is missing');
        const qt = q.terms as unknown as CustomsQuoteTerms;
        if (qt.duty.amount === 0) throw new AccordError('forbidden', 'without a duty no deal is needed');
        const p = (offer.terms as Record<string, Json>).payment as unknown as { chain: Did; currency: string; plan: unknown; keys: Record<string, Did>; pay_to: Record<string, unknown> } | undefined;
        if (!p || !this.opts.chains.includes(p.chain) || !samePlan(p.plan, customsPlan(qt.term_ms))) throw new AccordError('forbidden', `the plan must follow profile ${PROFILE}`);
        if (p.currency !== qt.duty.currency) throw new AccordError('forbidden', 'the payment must be in the currency of the price');
        if (p.keys?.customs !== qt.deal_key || !sameJson(p.pay_to?.customs, qt.pay_to)) throw new AccordError('forbidden', 'keys and addresses must be from the quote');
        const { fields, digest } = this.invoice((offer.terms as { invoice?: unknown }).invoice, offer.roles.importer!);
        if (digest !== qt.invoice) throw new AccordError('forbidden', 'the invoice is not the one in the quote');
        this.saveDecl(offerId(offer), { importer: offer.roles.importer!, invoice: digest, order: fields.order, duty: qt.duty.amount });
      },
      // the duty is locked exactly by the quote — release: a document for the buyer, the fact cleared
      replay: true,
      escrow: async (e: DealEvent) => {
        if (!(e.kind === 'line' && e.line?.payout === 0 && e.line.opening && this.node.paysUs(e.line.opening.recipient.owner))) return;
        const d = this.decl(e.escrow);
        if (!d || d.released || this.node.hasFact(e.escrow, 'cleared', 'customs')) return;
        if (e.line.opening.cap !== d.duty) { this.opts.log?.(`declaration ${e.escrow}: wrong duty`); return; }
        const held = this.release(d);
        const r = await this.node.fact(e.escrow as HashId, 'cleared', { about: documentDigest(held.document) }, 'customs');
        if (r.ok) this.saveDecl(e.escrow, { ...d, released: held.document.id });
        this.opts.log?.(r.ok ? `declaration ${e.escrow}: duty ${d.duty}, released` : `release not recorded: ${r.error}`);
      },
    };
  }
  handlers(): Record<string, MessageHandler> {
    return {
      [MT_DOCUMENT_FETCH]: async env => replyTo(this.node.keys, env, { type: MT_DOCUMENTS,
        body: { sealed: await seal({ documents: this.released().filter(h => h.document.holder === env.from) as unknown as Json }, [env.from]) } as unknown as Json }),
    };
  }
}
