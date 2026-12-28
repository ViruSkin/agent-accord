// Example of an employer node (ADR 0040, profile hire/v0): vacancies in the catalog; an application comes from a one-time key, with document
// copies: signatures, an issuer with the needed right, possession of the copy (a proof for us and this application), fields, revocation by the network.
// Shortlist; a job offer is a quote, the contract is an agreement where the person links the application key to themselves.
// A worker's license is revoked — we learn it from a network event the same second.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hashId, offerId, isDid, seal, AccordError, replyTo, verifyDocumentPresentation, verifyCredentialBundle, holderProofErrors, holderProofFromQr, documentDigest, statusTag, unseal,
  type Did, type Json, type MessageHandler, type TrustFeed, type Document } from 'accord-core';
import { documentRevocation } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { Issuer } from './issuer-service.ts';
import { PROFILE, ISSUER_CLAIM, DOC, MT_REFERENCE, referenceErrors, applyChallenge, linkOk, type Vacancy, type Application, type JobOfferTerms, type Money, type BundleT } from './profile.ts';

export const MT_APPLY = 'hire.apply';
interface Received { vacancy: string; applicant: Did; fields: Record<string, Record<string, Json>>; documents: Document[]; status: 'shortlisted' | 'hired'; raw: Json }

export class Employer {
  /** Work references are issued like any document of this sphere: as a batch of copies to the worker's one-time keys. */
  readonly issuer: Issuer;
  constructor(readonly node: Node, readonly o: { vacancies: Vacancy[]; trust: TrustFeed; salary: (v: Vacancy) => Money; log?: (s: string) => void }) {
    mkdirSync(this.dir, { recursive: true });
    this.issuer = new Issuer(node, { claims: [], ...(o.log ? { log: o.log } : {}) });
  }
  private refsFile() { return join(this.dir, 'references.json'); }
  /** Drafts of work references waiting for the worker's consent. */
  private drafts(): Record<Did, Record<string, Json>> { return existsSync(this.refsFile()) ? JSON.parse(readFileSync(this.refsFile(), 'utf8')) : {}; }
  /**
   * The work has ended: the draft reference is made from the contract (position, field, start date) and the end date. Only the profile's
   * fields; anything extra (extra) is refused. The worker collects the draft, checks it and consents — then we issue the copies.
   */
  endEmployment(employee: Did, o: { to: string; position?: string; extra?: Record<string, Json> }) {
    const d = this.node.deals().deals().find(x => x.status === 'concluded' && x.agreement.offer.profile === PROFILE && x.agreement.offer.roles.employee === employee);
    if (!d) throw new Error('there is no contract with this worker');
    const qt = d.agreement.offer.quotes.find(x => x.issuer === this.did)!.terms as unknown as JobOfferTerms;
    const v = this.o.vacancies.find(x => x.code === qt.vacancy);
    const name = String(this.node.credentialState()?.disclosures?.find(x => x.name === 'legal_name')?.value ?? '');
    const fields: Record<string, Json> = { employer: name, position: o.position ?? qt.title, field: v?.field ?? '', from: qt.start, to: o.to, ...(o.extra ?? {}) };
    const errs = referenceErrors(fields);
    if (errs.length) throw new Error(errs.join('; '));
    writeFileSync(this.refsFile(), JSON.stringify({ ...this.drafts(), [employee]: fields }, null, 2));
    this.o.log?.(`work reference for ${offerId(d.agreement.offer)}: draft ready`);
    return fields;
  }
  get did(): Did { return this.node.did; }
  private get dir() { return join(this.node.dir, 'hire'); }
  private get chainUrl() { return (this.node.config().chain as { url: string } | undefined)?.url ?? ''; }
  private file() { return join(this.dir, 'applications.json'); }
  applications(): Received[] { return existsSync(this.file()) ? JSON.parse(readFileSync(this.file(), 'utf8')) as Received[] : []; }
  private save(a: Received[]) { writeFileSync(this.file(), JSON.stringify(a, null, 2)); }
  private readonly revokedListeners: ((a: Received, d: Document) => void)[] = [];
  /** A worker's document is revoked (the license was suspended): a network event, no rechecks. */
  onRevoked(fn: (a: Received, d: Document) => void) { this.revokedListeners.push(fn); }
  watch() {
    this.node.party!.client.on(e => {
      if (e.kind !== 'document' || e.state !== 'revoked') return;
      for (const a of this.applications()) for (const d of a.documents)
        if (statusTag(d) === e.tag && d.sigs.some(s => s.by === e.by)) for (const fn of this.revokedListeners) fn(a, d);
    });
  }

  /** Check an application: each required document is a copy held by the author of the application; an issuer with the right; fields; not revoked. */
  private async check(env: { from: Did; body: Json }): Promise<Received> {
    const app = env.body as unknown as Application;
    const v = this.o.vacancies.find(x => x.code === app?.vacancy);
    if (!v) throw new AccordError('not_found', 'no such vacancy');
    const view = this.o.trust.view, challenge = applyChallenge(v.code, env.from);
    const fields: Received['fields'] = {}, documents: Document[] = [];
    for (const r of v.requires) {
      let ok: { fields: Record<string, Json>; document: Document } | null = null, why = `document ${r.type} is required`;
      for (const d of app.documents ?? []) {
        const holder = (d.presentation?.document as { holder?: Did } | undefined)?.holder;
        if (!holder) continue;
        const p = verifyDocumentPresentation(d.presentation, holder, view);
        if (!p.ok || p.document.type !== r.type) continue;
        let proofErr: string[];
        try { proofErr = holderProofErrors(holderProofFromQr(d.proof), { tag: documentDigest(p.document), holder, requester: this.did, challenge }); } catch { proofErr = ['no holder proof']; }
        if (proofErr.length) { why = `${r.type}: ${proofErr[0]}`; continue; }
        if (!p.signers.some(s => s.kind === 'organization' && s.claims[ISSUER_CLAIM[r.type]!] === true)) { why = `${r.type} was issued by someone not entitled to issue it`; continue; }
        if (Object.entries(r.match).some(([k, x]) => p.fields[k] !== x)) { why = `${r.type}: does not fit`; continue; }
        if (await documentRevocation(this.chainUrl, p.document)) { why = `${r.type} is revoked`; continue; }
        ok = { fields: p.fields, document: p.document }; break;
      }
      if (!ok) throw new AccordError('forbidden', why);
      fields[r.type] = ok.fields; documents.push(ok.document);
    }
    return { vacancy: v.code, applicant: env.from, fields, documents, status: 'shortlisted', raw: env.body };
  }
  handlers(): Record<string, MessageHandler> {
    return {
      ...this.issuer.handlers(),
      // work reference: without confirm — the draft goes to the worker; with confirm (draft hash) and keys — issue the copies
      [MT_REFERENCE]: async env => {
        const b = (env.body ?? {}) as { confirm?: unknown; keys?: unknown };
        const fields = this.drafts()[env.from];
        if (!fields) throw new AccordError('not_found', 'there is no work reference for you');
        if (b.confirm === undefined) return replyTo(this.node.keys, env, { type: MT_REFERENCE, body: { draft: fields } });
        if (b.confirm !== hashId(fields)) throw new AccordError('conflict', 'the draft has changed — look at it again');
        if (!Array.isArray(b.keys) || !b.keys.length || b.keys.length > 10 || !b.keys.every(isDid)) throw new AccordError('bad_request', '{ confirm, keys: did[] ≤ 10 }');
        const copies = this.issuer.issue(env.from, DOC.reference, fields, 50 * 365 * 86_400_000, b.keys as Did[]);
        const { [env.from]: _done, ...rest } = this.drafts();
        writeFileSync(this.refsFile(), JSON.stringify(rest, null, 2));
        return replyTo(this.node.keys, env, { type: MT_REFERENCE, body: { sealed: await seal({ documents: copies as unknown as Json }, [env.from]) } as unknown as Json });
      },
      [MT_APPLY]: async env => {
        const r = await this.check(env as never);
        this.save([...this.applications().filter(a => a.applicant !== r.applicant), r]);
        this.o.log?.(`application for ${r.vacancy}: shortlisted`);
        return replyTo(this.node.keys, env, { type: MT_APPLY, body: { status: 'shortlisted' } });
      },
    };
  }
  behavior(): DealBehavior {
    return {
      quote: async req => {
        // a job offer goes only to the author of a shortlisted application: the person shows (with their did) that the application key is theirs
        const b = (req.body ?? {}) as { application?: unknown; link?: unknown };
        const a = this.applications().find(x => x.applicant === b.application && x.status === 'shortlisted');
        if (!a) throw new AccordError('forbidden', 'this application is not on the shortlist');
        if (!linkOk(a.applicant, req.from, this.did, String(b.link ?? ''))) throw new AccordError('forbidden', 'the application is not linked to you');
        const v = this.o.vacancies.find(x => x.code === a.vacancy)!;
        const terms: JobOfferTerms = { vacancy: v.code, application: a.applicant, title: v.title, salary: await seal(this.o.salary(v) as unknown as Json, [req.from, this.did]) as unknown as Json,
          start: new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10), trial_days: 90 };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 7 * 86_400_000 };
      },
      accept: async (offer, ctx) => {
        if (Object.keys(offer.roles).sort().join(',') !== 'employee,employer' || offer.roles.employer !== this.did) throw new AccordError('forbidden', 'roles: employee and employer');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'our job offer is missing');
        const qt = q.terms as unknown as JobOfferTerms, t = offer.terms as Record<string, Json>;
        // the person links the application to themselves: their did signed the application key
        if (!linkOk(qt.application, offer.roles.employee!, this.did, String(t.link ?? ''))) throw new AccordError('forbidden', 'the application is not linked to this person');
        const cred = await unseal(t.credential as never, this.node.keys).catch(() => null) as unknown as BundleT | null;
        const c = verifyCredentialBundle(cred, offer.roles.employee!, this.o.trust.view);
        if (!c.ok || c.claims.human !== true) throw new AccordError('forbidden', 'a personal passport is required');
      },
      concluded: async a => {
        const qt = a.offer.quotes.find(x => x.issuer === this.did)!.terms as unknown as JobOfferTerms;
        this.save(this.applications().map(x => x.applicant === qt.application ? { ...x, status: 'hired' as const } : x));
        this.o.log?.(`hired for ${qt.vacancy}`);
      },
    };
  }
}

/** Vacancies in the catalog (schema jobs). */
export async function publishVacancies(e: Employer, indexer: Did, card: { name: string; industry: string }) {
  await e.node.publish(indexer, 'jobs', 'jobs.employer', card as unknown as Json);
  for (const v of e.o.vacancies) await e.node.publish(indexer, 'jobs', 'jobs.vacancy', {
    code: v.code, title: v.title, field: v.field, salary_from: v.salary_from, location: v.location, remote: v.remote,
    requires: v.requires.map(r => `${r.type}(${r.fields.join(', ')})`).join('; '),
  } as unknown as Json);
}
