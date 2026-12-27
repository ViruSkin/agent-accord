// Пример узла ведомства (ADR 0039, профиль gov/v0): выдаёт справки, выписки и разрешения. Котировка услуги с пошлиной
// и сроком по закону; согласие — только если заявитель человек и предъявил нужные документы нужных ведомств, и ни один
// не отозван (проверка в сети в момент приёма); выдача документа владельцу, отказ с причиной, отзыв. Выданное на
// основании чужого документа отзывается само, как только тот отозван: ведомство слушает события сети, а не опрашивает.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seal, unseal, AccordError, verifyCredentialBundle, verifyDocumentPresentation, draftDocument, signDocument, selectDisclosures, replyTo, hashId, statusTag, documentDigest,
  MT_DOCUMENT_FETCH, MT_DOCUMENTS, type Did, type Json, type HashId, type TrustFeed, type MessageHandler, type HeldDocument, type Document } from 'accord-core';
import { documentRevocation, documentRevokeBody, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, AGENCY_CLAIM, COURT, govPlan, samePlan, type CourtQuoteTerms, type GovService, type AgencyQuoteTerms, type GovPayment, type Application } from './profile.ts';

/** Поля документа по заявлению: что ведомство пишет в справку или разрешение (у каждого своё). */
export type Compose = (s: GovService, a: { applicant: Did; claims: Record<string, Json>; documents: Record<string, Record<string, Json>> }) => Record<string, Json>;
export interface AgencyOptions {
  chains: Did[];
  /** Вид ведомства — как в его паспорте (AGENCY_CLAIM). */
  kind: string;
  services: GovService[];
  /** Доверенные аккредиторы: паспорта заявителей и ведомств, подписавших документы. */
  trust: TrustFeed;
  compose: Compose;
  /** Выдавать сразу после оплаты (справка из реестра) или после проверки человеком (issue вручную). */
  auto?: boolean;
  /** Суд для обжалования отказов (ADR 0046). */
  court?: { did: Did; url: string };
  log?: (s: string) => void;
}
/** Заявление: услуга, заявитель, поля, предъявленные документы (для отзыва следом). */
interface Case { service: string; applicant: Did; fields: Record<string, Json>; deps: Document[]; issued?: string }
/** Выданный документ и документы, на основании которых он выдан. */
interface Issued { held: HeldDocument; deps: Document[]; revoked?: string }

export class Agency {
  constructor(readonly node: Node, readonly opts: AgencyOptions) { mkdirSync(join(this.dir, 'cases'), { recursive: true }); mkdirSync(join(this.dir, 'issued'), { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dir() { return join(this.node.dir, 'gov'); }
  private caseFile(id: string) { return join(this.dir, 'cases', `${id.replace(':', '-')}.json`); }
  private case(id: string): Case | null { return existsSync(this.caseFile(id)) ? JSON.parse(readFileSync(this.caseFile(id), 'utf8')) as Case : null; }
  private saveCase(id: string, c: Case) { writeFileSync(this.caseFile(id), JSON.stringify(c, null, 2) + '\n'); }
  private issuedFile(docId: string) { return join(this.dir, 'issued', `${hashId({ docId }).slice(-24)}.json`); }
  private issuedDoc(docId: string): Issued | null { return existsSync(this.issuedFile(docId)) ? JSON.parse(readFileSync(this.issuedFile(docId), 'utf8')) as Issued : null; }
  private allIssued(): Issued[] { return this.list().map(id => this.issuedDoc(id)!).filter(Boolean); }
  private list(): string[] { const p = join(this.dir, 'index.json'); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as string[] : []; }
  private passport() {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new AccordError('internal', 'у ведомства нет паспорта');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization', AGENCY_CLAIM]) };
  }
  private get chainUrl() { return (this.node.config().chain as { url: string } | undefined)?.url ?? ''; }

  /** Слушать отзывы в сети: отозван документ, на основании которого мы выдали свой, — отзываем свой следом. */
  watch() {
    this.node.party!.client.on(e => {
      if (e.kind !== 'document' || e.state !== 'revoked') return;
      for (const x of this.allIssued()) {
        if (x.revoked) continue;
        const dep = x.deps.find(d => statusTag(d) === e.tag && d.sigs.some(s => s.by === e.by));
        if (dep) void this.revoke(x.held.document.id, `отозван документ-основание ${dep.type}`);
      }
    });
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const s = this.opts.services.find(x => x.code === ((req.body ?? {}) as { service?: unknown }).service);
        if (!s) throw new AccordError('not_found', 'такой услуги нет');
        const terms: AgencyQuoteTerms = { service: s.code, title: s.title, doc_type: s.doc_type, fee: s.fee, term_ms: s.term_ms, requires: s.requires,
          credential: this.passport(), deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo(), ...(this.opts.court ? { court: this.opts.court } : {}) };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 30 * 60_000 };
      },
      accept: async (offer, ctx) => {
        const court = this.opts.court;
        if (Object.keys(offer.roles).sort().join(',') !== (court ? 'agency,applicant,court' : 'agency,applicant') || offer.roles.agency !== this.did) throw new AccordError('forbidden', court ? 'роли: applicant, agency и court' : 'роли: applicant и agency');
        if (court && offer.roles.court !== court.did) throw new AccordError('forbidden', 'обжалование — в нашем суде');
        const cq = court ? offer.quotes.find(x => x.issuer === court.did) : undefined;
        if (court && !cq) throw new AccordError('forbidden', 'нет котировки суда');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'в заявлении нет нашей котировки');
        const qt = q.terms as unknown as AgencyQuoteTerms, s = this.opts.services.find(x => x.code === qt.service)!;
        const t = offer.terms as Record<string, Json>, p = t.payment as unknown as GovPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'пошлина — через доверенную сеть Accord');
        if (!samePlan(p.plan, govPlan(s.term_ms, cq ? (cq.terms as unknown as CourtQuoteTerms).rules : undefined))) throw new AccordError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
        if (cq && p.keys?.court !== (cq.terms as unknown as CourtQuoteTerms).deal_key) throw new AccordError('forbidden', 'ключ суда — из его котировки');
        if (p.keys?.agency !== qt.deal_key || JSON.stringify(p.pay_to?.agency) !== JSON.stringify(qt.pay_to)) throw new AccordError('forbidden', 'ключи и адреса — из котировки');
        const app = await unseal(t.application as never, this.node.keys).catch(() => null) as unknown as Application | null;
        if (!app) throw new AccordError('forbidden', 'нет заявления');
        const view = this.opts.trust.view, applicant = offer.roles.applicant!;
        const v = verifyCredentialBundle(app.credential, applicant, view);
        if (!v.ok) throw new AccordError('forbidden', `паспорт заявителя: ${v.errors.join('; ')}`);
        if (v.claims.human !== true) throw new AccordError('forbidden', 'заявитель — человек');
        // каждый нужный документ: владелец — заявитель, подписан нужным ведомством, срок, и не отозван — по сети, сейчас
        const documents: Record<string, Record<string, Json>> = {}, deps: Document[] = [];
        for (const r of s.requires) {
          const found = app.documents.map(d => verifyDocumentPresentation(d, applicant, view)).find(x => x.ok && x.document.type === r.type);
          if (!found || !found.ok) throw new AccordError('forbidden', `нужен документ ${r.type}`);
          if (!found.signers.some(x => x.kind === 'organization' && x.claims[AGENCY_CLAIM] === r.agency)) throw new AccordError('forbidden', `${r.type} должно подписать ведомство ${r.agency}`);
          if (await documentRevocation(this.chainUrl, found.document)) throw new AccordError('forbidden', `документ ${r.type} отозван`);
          documents[r.type] = found.fields; deps.push(found.document);
        }
        this.saveCase(offer.id, { service: s.code, applicant, fields: this.opts.compose(s, { applicant, claims: v.claims, documents }), deps });
      },
      escrow: async (e: DealEvent) => {
        // суд отменил наш отказ — решение исполняем: выдаём документ (ADR 0046)
        const fact = e.kind === 'fact' ? e.change.fact as { event?: string; role?: string } | null : null;
        if (fact?.event === 'annulled' && fact.role === COURT && this.case(e.escrow) && !this.case(e.escrow)!.issued) {
          this.opts.log?.(`заявление ${e.escrow}: суд отменил отказ — выдаём`);
          await this.issue(e.escrow as HashId).catch(err => this.opts.log?.(`выдача по решению суда: ${(err as Error).message}`));
          return;
        }
        if (!(e.kind === 'line' && e.line?.opening?.recipient.owner === this.node.payTo().owner)) return;
        const d = this.node.deals().deal(e.escrow as HashId);
        const c = this.case(d?.agreement.offer.id ?? '');
        if (!d || !c) return;
        const s = this.opts.services.find(x => x.code === c.service)!;
        if (e.line.opening.cap !== s.fee.amount) { this.opts.log?.(`заявление ${e.escrow}: пошлина не та`); return; }
        this.saveCase(e.escrow, c);
        this.opts.log?.(`заявление ${e.escrow}: пошлина внесена, срок — ${s.term_ms} мс`);
        if (this.opts.auto) await this.issue(e.escrow as HashId);
      },
    };
  }

  /** Выдать документ по заявлению: подпись ведомства, владелец — заявитель; отпечаток — в факт issued. */
  async issue(id: HashId) {
    const c = this.case(id);
    if (!c) throw new Error('нет такого заявления');
    if (c.issued) throw new Error('уже выдано');
    const s = this.opts.services.find(x => x.code === c.service)!;
    const { document, disclosures } = draftDocument({ type: s.doc_type, holder: c.applicant, fields: c.fields, ttlMs: s.ttl_ms, decoys: 2 });
    const held: HeldDocument = { document: signDocument(this.node.keys, document), disclosures, signers: [this.passport()] };
    writeFileSync(this.issuedFile(held.document.id), JSON.stringify({ held, deps: c.deps } satisfies Issued, null, 2));
    writeFileSync(join(this.dir, 'index.json'), JSON.stringify([...this.list(), held.document.id]));
    const r = await this.node.fact(id, 'issued', { about: documentDigest(held.document) }, 'agency');
    if (r.ok) this.saveCase(id, { ...c, issued: held.document.id });
    this.opts.log?.(r.ok ? `заявление ${id}: выдано ${s.doc_type}` : `выдача не записана: ${r.error}`);
    return { ...r, document: held };
  }
  /** Отказать с причиной: пошлина вернётся заявителю. */
  refuse(id: HashId, reason: string) { return this.node.fact(id, 'refused', { reason }, 'agency'); }
  /** Отозвать выданный документ: операция сети; все, кто на него опирается, узнают сразу. */
  async revoke(docId: string, reason: string) {
    const x = this.issuedDoc(docId);
    if (!x || x.revoked) return { ok: false, error: 'нет такого документа или уже отозван' };
    // отметка до отправки: событие сети может прийти раньше ответа на операцию; не удалось — снимаем
    writeFileSync(this.issuedFile(docId), JSON.stringify({ ...x, revoked: reason }, null, 2));
    const r = await this.node.party!.client.send('document.revoke', documentRevokeBody(x.held.document));
    if (!r.ok && !/уже/.test(r.error ?? '')) writeFileSync(this.issuedFile(docId), JSON.stringify(x, null, 2));
    this.opts.log?.(r.ok ? `отозван ${x.held.document.type}: ${reason}` : `отзыв не записан: ${r.error}`);
    return r;
  }
  isRevoked(docId: string) { return !!this.issuedDoc(docId)?.revoked; }

  /** Владелец забирает свои документы (ответ запечатан для него). */
  handlers(): Record<string, MessageHandler> {
    return {
      [MT_DOCUMENT_FETCH]: async env => replyTo(this.node.keys, env, { type: MT_DOCUMENTS,
        body: { sealed: await seal({ documents: this.allIssued().filter(x => x.held.document.holder === env.from).map(x => x.held) as unknown as Json }, [env.from]) } as unknown as Json }),
    };
  }
}

/** Опубликовать ведомство и его услуги в каталоге (схема gov). */
export async function publishServices(a: Agency, indexer: Did, card: { name: string; region: string }) {
  await a.node.publish(indexer, 'gov', 'gov.agency', { ...card, kind: a.opts.kind } as unknown as Json);
  for (const s of a.opts.services) await a.node.publish(indexer, 'gov', 'gov.service', {
    code: s.code, title: s.title, agency: a.opts.kind, fee: s.fee, term_days: Math.max(1, Math.round(s.term_ms / 86_400_000)), requires: s.requires.map(r => r.type).join(', '), region: card.region,
  } as unknown as Json);
}
