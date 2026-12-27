// Пример узла таможни (ADR 0048, профиль customs/v0): декларация — счёт магазина (документ, владелец — покупатель),
// пошлина по открытому тарифу; до порога — выпуск сразу, иначе — после уплаты пошлины в эскроу. Выпуск — документ таможни
// на покупателя: его покупатель показывает магазину, и тот отправляет товар через границу.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seal, AccordError, verifyDocumentPresentation, draftDocument, signDocument, selectDisclosures, replyTo, documentDigest, offerId,
  MT_DOCUMENT_FETCH, MT_DOCUMENTS, type Did, type Json, type HashId, type TrustView, type MessageHandler, type HeldDocument } from 'accord-core';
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
  private saveDecl(id: string, d: Declaration) { writeFileSync(this.file(`${id.replace(':', '-')}.json`), JSON.stringify(d)); }
  private released(): HeldDocument[] { const p = this.file('released.json'); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as HeldDocument[] : []; }
  private passport() {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new AccordError('internal', 'у таможни нет паспорта');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization', CUSTOMS_CLAIM]) };
  }
  /** Выпуск: документ на покупателя — отпечаток счёта, сделка, страна, пошлина. */
  private release(d: Declaration): HeldDocument {
    const c = draftDocument({ type: RELEASE, holder: d.importer, ttlMs: 90 * 86_400_000,
      fields: { invoice: d.invoice, order: d.order, country: this.opts.country, duty: { amount: d.duty, currency: this.opts.tariff.currency } } });
    const held: HeldDocument = { document: signDocument(this.node.keys, c.document), disclosures: c.disclosures, signers: [this.passport()] };
    writeFileSync(this.file('released.json'), JSON.stringify([...this.released(), held]));
    return held;
  }
  /** Счёт из декларации: подписан организацией, владелец — декларант, все поля счёта. */
  private invoice(raw: unknown, importer: Did) {
    const v = verifyDocumentPresentation(raw, importer, this.opts.view());
    if (!v.ok) throw new AccordError('forbidden', `счёт: ${v.errors.join('; ')}`);
    if (v.document.type !== INVOICE || !v.signers.some(s => s.kind === 'organization')) throw new AccordError('forbidden', 'нужен счёт продавца-организации');
    const f = v.fields as unknown as InvoiceFields;
    if (!Array.isArray(f.items) || !f.total || typeof f.order !== 'string') throw new AccordError('forbidden', 'в счёте нужны строки, итог и сделка');
    if (f.items.reduce((s, l) => s + l.value, 0) !== f.total.amount) throw new AccordError('forbidden', 'итог счёта не равен сумме строк');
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
        // до порога — без пошлины: выпуск сразу, в котировке, только покупателю
        if (duty === 0) { terms.release = await seal(this.release(d) as unknown as Json, [req.from]) as unknown as Json; this.opts.log?.('посылка до порога — выпущена'); }
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 30 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (Object.keys(offer.roles).sort().join(',') !== 'customs,importer' || offer.roles.customs !== this.did) throw new AccordError('forbidden', 'роли: importer и customs');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'нет нашей котировки');
        const qt = q.terms as unknown as CustomsQuoteTerms;
        if (qt.duty.amount === 0) throw new AccordError('forbidden', 'без пошлины сделка не нужна');
        const p = (offer.terms as Record<string, Json>).payment as unknown as { chain: Did; plan: unknown; keys: Record<string, Did>; pay_to: Record<string, unknown> } | undefined;
        if (!p || !this.opts.chains.includes(p.chain) || !samePlan(p.plan, customsPlan(qt.term_ms))) throw new AccordError('forbidden', `план — по профилю ${PROFILE}`);
        if (p.keys?.customs !== qt.deal_key || JSON.stringify(p.pay_to?.customs) !== JSON.stringify(qt.pay_to)) throw new AccordError('forbidden', 'ключи и адреса — из котировки');
        const { fields, digest } = this.invoice((offer.terms as { invoice?: unknown }).invoice, offer.roles.importer!);
        if (digest !== qt.invoice) throw new AccordError('forbidden', 'счёт не тот, что в котировке');
        this.saveDecl(offerId(offer), { importer: offer.roles.importer!, invoice: digest, order: fields.order, duty: qt.duty.amount });
      },
      // пошлина заблокирована ровно по котировке — выпускаем: документ покупателю, факт cleared
      escrow: async (e: DealEvent) => {
        if (!(e.kind === 'line' && e.line?.opening?.recipient.owner === this.node.payTo().owner)) return;
        const d = this.decl(e.escrow);
        if (!d || d.released) return;
        if (e.line.opening.cap !== d.duty) { this.opts.log?.(`декларация ${e.escrow}: пошлина не та`); return; }
        const held = this.release(d);
        const r = await this.node.fact(e.escrow as HashId, 'cleared', { about: documentDigest(held.document) }, 'customs');
        if (r.ok) this.saveDecl(e.escrow, { ...d, released: held.document.id });
        this.opts.log?.(r.ok ? `декларация ${e.escrow}: пошлина ${d.duty}, выпущено` : `выпуск не записан: ${r.error}`);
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
