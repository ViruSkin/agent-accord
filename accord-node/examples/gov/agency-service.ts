// Example of an agency node (ADR 0039, profile gov/v0): issues certificates, extracts and permits. A service quote with the state fee
// and the statutory term; acceptance only if the applicant is a person and presented the required documents from the required agencies, and none
// is revoked (checked in the network at the moment of acceptance); issuing the document to the holder, refusal with a reason, revocation. What was issued on
// the basis of someone else's document is revoked by itself as soon as that one is revoked: the agency listens to network events and does not poll.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { seal, unseal, AccordError, verifyCredentialBundle, verifyDocumentPresentation, draftDocument, signDocument, selectDisclosures, replyTo, hashId, statusTag, documentDigest,
  MT_DOCUMENT_FETCH, MT_DOCUMENTS, type Did, type Json, type HashId, type TrustFeed, type MessageHandler, type HeldDocument, type Document, writeJson, offerId } from 'accord-core';
import { sameJson } from 'accord-core';
import { documentRevocation, revokes, documentRevokeBody, type DealEvent, factBy } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, AGENCY_CLAIM, COURT, govPlan, samePlan, type CourtQuoteTerms, type GovService, type AgencyQuoteTerms, type GovPayment, type Application } from './profile.ts';

/** Document fields for an application: what the agency writes into a certificate or permit (each has its own). */
export type Compose = (s: GovService, a: { applicant: Did; claims: Record<string, Json>; documents: Record<string, Record<string, Json>> }) => Record<string, Json>;
export interface AgencyOptions {
  chains: Did[];
  /** Type of agency — as in its passport (AGENCY_CLAIM). */
  kind: string;
  services: GovService[];
  /** Trusted accreditors: passports of applicants and of the agencies that signed the documents. */
  trust: TrustFeed;
  compose: Compose;
  /** Issue right after payment (a certificate from a registry) or after a human check (issue manually). */
  auto?: boolean;
  /** Court for appeals of refusals (ADR 0046). */
  court?: { did: Did; url: string };
  /** Under whose courts our documents are (ADR 0160): a court there may annul them. */
  jurisdiction?: string;
  log?: (s: string) => void;
}
/** Application: service, applicant, fields, presented documents (for the follow-up revocation). */
interface Case { service: string; applicant: Did; fields: Record<string, Json>; deps: Document[]; issued?: string }
/** An issued document and the documents on whose basis it was issued. */
interface Issued { held: HeldDocument; deps: Document[]; revoked?: string }

export class Agency {
  constructor(readonly node: Node, readonly opts: AgencyOptions) { mkdirSync(join(this.dir, 'cases'), { recursive: true }); mkdirSync(join(this.dir, 'issued'), { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dir() { return join(this.node.dir, 'gov'); }
  private caseFile(id: string) { return join(this.dir, 'cases', `${id.replace(':', '-')}.json`); }
  private case(id: string): Case | null { return existsSync(this.caseFile(id)) ? JSON.parse(readFileSync(this.caseFile(id), 'utf8')) as Case : null; }
  private saveCase(id: string, c: Case) { writeJson(this.caseFile(id), c); }
  private issuedFile(docId: string) { return join(this.dir, 'issued', `${hashId({ docId }).slice(-24)}.json`); }
  private issuedDoc(docId: string): Issued | null { return existsSync(this.issuedFile(docId)) ? JSON.parse(readFileSync(this.issuedFile(docId), 'utf8')) as Issued : null; }
  private allIssued(): Issued[] { return this.list().map(id => this.issuedDoc(id)!).filter(Boolean); }
  private list(): string[] { const p = join(this.dir, 'index.json'); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as string[] : []; }
  private passport() {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new AccordError('internal', 'the agency has no passport');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization', AGENCY_CLAIM]) };
  }
  private get chain() { if (!this.node.party) throw new AccordError('unavailable', 'the node is not connected to the Accord network'); return this.node.party.client; }

  /** Listen to revocations in the network: a document on whose basis we issued ours is revoked — revoke ours after it. */
  watch() {
    this.node.party!.client.on(e => {
      if (e.kind !== 'document' || e.state !== 'revoked') return;
      for (const x of this.allIssued()) {
        if (x.revoked) continue;
        for (const dep of x.deps) void revokes(this.chain, e, dep).then(yes => { if (yes) return this.revoke(x.held.document.id, `supporting document ${dep.type} revoked`); });
      }
    });
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const s = this.opts.services.find(x => x.code === ((req.body ?? {}) as { service?: unknown }).service);
        if (!s) throw new AccordError('not_found', 'no such service');
        const terms: AgencyQuoteTerms = { service: s.code, title: s.title, doc_type: s.doc_type, fee: s.fee, term_ms: s.term_ms, requires: s.requires,
          credential: this.passport(), deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo(), ...(this.opts.court ? { court: this.opts.court } : {}) };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 30 * 60_000 };
      },
      accept: async (offer, ctx) => {
        const court = this.opts.court;
        if (Object.keys(offer.roles).sort().join(',') !== (court ? 'agency,applicant,court' : 'agency,applicant') || offer.roles.agency !== this.did) throw new AccordError('forbidden', court ? 'roles: applicant, agency and court' : 'roles: applicant and agency');
        if (court && offer.roles.court !== court.did) throw new AccordError('forbidden', 'appeals go to our court');
        const cq = court ? offer.quotes.find(x => x.issuer === court.did) : undefined;
        if (court && !cq) throw new AccordError('forbidden', 'no court quote');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'our quote is not in the application');
        const qt = q.terms as unknown as AgencyQuoteTerms, s = this.opts.services.find(x => x.code === qt.service)!;
        const t = offer.terms as Record<string, Json>, p = t.payment as unknown as GovPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'the state fee must go through a trusted Accord network');
        if (p.currency !== qt.fee.currency) throw new AccordError('forbidden', 'the payment must be in the currency of the price');
        if (!samePlan(p.plan, govPlan(s.term_ms, cq ? (cq.terms as unknown as CourtQuoteTerms).rules : undefined))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
        if (cq && p.keys?.court !== (cq.terms as unknown as CourtQuoteTerms).deal_key) throw new AccordError('forbidden', 'the court key must be from its quote');
        if (p.keys?.agency !== qt.deal_key || !sameJson(p.pay_to?.agency, qt.pay_to)) throw new AccordError('forbidden', 'keys and addresses must be from the quote');
        const app = await unseal(t.application as never, this.node.keys).catch(() => null) as unknown as Application | null;
        if (!app) throw new AccordError('forbidden', 'no application');
        const view = this.opts.trust.view, applicant = offer.roles.applicant!;
        const v = verifyCredentialBundle(app.credential, applicant, view);
        if (!v.ok) throw new AccordError('forbidden', `applicant passport: ${v.errors.join('; ')}`);
        if (v.claims.human !== true) throw new AccordError('forbidden', 'the applicant must be a person');
        // each required document: the holder is the applicant, signed by the required agency, valid by term and not revoked — by the network, right now
        const documents: Record<string, Record<string, Json>> = {}, deps: Document[] = [];
        for (const r of s.requires) {
          const found = app.documents.map(d => verifyDocumentPresentation(d, applicant, view)).find(x => x.ok && x.document.type === r.type);
          if (!found || !found.ok) throw new AccordError('forbidden', `document ${r.type} is required`);
          if (!found.signers.some(x => x.kind === 'organization' && x.claims[AGENCY_CLAIM] === r.agency)) throw new AccordError('forbidden', `${r.type} must be signed by the ${r.agency} agency`);
          if (await documentRevocation(this.chain, found.document)) throw new AccordError('forbidden', `document ${r.type} is revoked`);
          documents[r.type] = found.fields; deps.push(found.document);
        }
        this.saveCase(offerId(offer), { service: s.code, applicant, fields: this.opts.compose(s, { applicant, claims: v.claims, documents }), deps });
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        // the court overturned our refusal — comply with the ruling: issue the document (ADR 0046)
        const c = this.case(e.escrow), issued = !!c?.issued || this.node.hasFact(e.escrow, 'issued', 'agency');
        if (factBy(e, 'annulled', COURT) && c && !issued) {
          this.opts.log?.(`application ${e.escrow}: the court overturned the refusal — issuing`);
          await this.issue(e.escrow as HashId).catch(err => this.opts.log?.(`issue by the court's ruling: ${(err as Error).message}`));
          return;
        }
        if (!(e.kind === 'line' && e.line?.payout === 0 && e.line.opening && this.node.paysUs(e.line.opening.recipient.owner))) return;
        const fee = (this.node.deals().deal(e.escrow as HashId)?.agreement.offer.quotes.find(x => x.issuer === this.did)?.terms as unknown as AgencyQuoteTerms | undefined)?.fee;
        if (!fee || !c || issued) return;
        const s = this.opts.services.find(x => x.code === c.service)!;
        if (e.line.opening.cap !== fee.amount) { this.opts.log?.(`application ${e.escrow}: wrong state fee`); return; }
        this.opts.log?.(`application ${e.escrow}: state fee paid in, term — ${s.term_ms} ms`);
        if (this.opts.auto) await this.issue(e.escrow as HashId).catch(err => this.opts.log?.(`application ${e.escrow}: ${(err as Error).message}`));
      },
    };
  }

  /** Issue the document for an application: the agency's signature, the holder is the applicant; the digest goes into the fact issued. */
  async issue(id: HashId) {
    const c = this.case(id);
    if (!c) throw new Error('no such application');
    if (c.issued) throw new Error('already issued');
    const s = this.opts.services.find(x => x.code === c.service)!;
    const { document, disclosures } = draftDocument({ type: s.doc_type, holder: c.applicant, fields: c.fields, ttlMs: s.ttl_ms, decoys: 2, ...(this.opts.jurisdiction ? { jurisdiction: this.opts.jurisdiction } : {}) });
    const held: HeldDocument = { document: signDocument(this.node.keys, document), disclosures, signers: [this.passport()] };
    writeJson(this.issuedFile(held.document.id), { held, deps: c.deps } satisfies Issued);
    writeJson(join(this.dir, 'index.json'), [...this.list(), held.document.id]);
    const r = await this.node.fact(id, 'issued', { about: documentDigest(held.document) }, 'agency');
    if (r.ok) this.saveCase(id, { ...c, issued: held.document.id });
    this.opts.log?.(r.ok ? `application ${id}: issued ${s.doc_type}` : `issue not recorded: ${r.error}`);
    return { ...r, document: held };
  }
  /** Refuse with a reason: the state fee goes back to the applicant. */
  refuse(id: HashId, reason: string) { return this.node.fact(id, 'refused', { reason }, 'agency'); }
  /** Revoke an issued document: a network operation; everyone relying on it learns at once. */
  async revoke(docId: string, reason: string) {
    const x = this.issuedDoc(docId);
    if (!x || x.revoked) return { ok: false, error: 'no such document or it is already revoked' };
    // mark before sending: the network event may come before the reply to the operation; if it failed — unmark
    writeJson(this.issuedFile(docId), { ...x, revoked: reason });
    const r = await this.node.party!.client.send('document.revoke', documentRevokeBody(x.held.document));
    if (!r.ok && !/already/.test(r.error ?? '')) writeJson(this.issuedFile(docId), x);
    this.opts.log?.(r.ok ? `revoked ${x.held.document.type}: ${reason}` : `revocation not recorded: ${r.error}`);
    return r;
  }
  isRevoked(docId: string) { return !!this.issuedDoc(docId)?.revoked; }

  /** The holder collects their documents (the reply is sealed for them). */
  handlers(): Record<string, MessageHandler> {
    return {
      [MT_DOCUMENT_FETCH]: async env => replyTo(this.node.keys, env, { type: MT_DOCUMENTS,
        body: { sealed: await seal({ documents: this.allIssued().filter(x => x.held.document.holder === env.from).map(x => x.held) as unknown as Json }, [env.from]) } as unknown as Json }),
    };
  }
}

/** Publish the agency and its services in the catalog (schema gov). */
export async function publishServices(a: Agency, indexer: Did, card: { name: string; region: string }) {
  await a.node.publish(indexer, 'gov', 'gov.agency', { ...card, kind: a.opts.kind } as unknown as Json);
  for (const s of a.opts.services) await a.node.publish(indexer, 'gov', 'gov.service', {
    code: s.code, title: s.title, agency: a.opts.kind, fee: s.fee, term_days: Math.max(1, Math.round(s.term_ms / 86_400_000)), requires: s.requires.map(r => r.type).join(', '), region: card.region,
  } as unknown as Json);
}
