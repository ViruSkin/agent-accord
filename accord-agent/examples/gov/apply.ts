// Government services at the applicant's agent (profile gov/v0, ADR 0039): the service quote (the agency's passport, the statutory fee),
// the application — the passport and the required documents of other agencies, only the required fields; the fee in escrow; the agent collects the document
// itself once the agency has issued it (a network event). Plus the checker, to whom the applicant shows the document (a bank,
// a venue, an employer): checking signatures and revocation at the moment of presentation, and an event if the document is revoked later.
import { seal, selectDisclosures, verifyCredentialBundle, verifyDocumentPresentation, statusTag, documentDigest,
  type Did, type Json, type Quote, type HashId, type HeldDocument, type DocumentPresentation, type Document } from 'accord-core';
import { documentRevocation, type ChainSource } from '../../../accord-chain/src/index.ts';
import type { Agent } from '../../src/agent.ts';
import { request, createEnvelope } from 'accord-core';
import { PROFILE, AGENCY_CLAIM, COURT, govPlan, type CourtQuoteTerms, type AgencyQuoteTerms, type Money, type Requirement } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface CheckedService { agency: Did; url: string; quote: Quote; terms: AgencyQuoteTerms;
  /** The court for appeals (ADR 0046): its quote with the rules, the passport verified. */
  court?: { did: Did; url: string; quote: Quote; terms: CourtQuoteTerms } }

/** The service quote: a passport of the right kind of agency; the fee as in the catalog. */
export async function quoteService(agent: Agent, a: { author: Did; url?: string | null }, o: { service: string; agency: string; fee: Money }): Promise<CheckedService> {
  if (!a.url) throw new Error("the agency's address is unknown");
  const quote = await agent.deals.requestQuote(a.author, a.url, { service: o.service });
  const t = quote.terms as unknown as AgencyQuoteTerms;
  const v = verifyCredentialBundle(t.credential, a.author, (await agent.trust()).view);
  if (!v.ok) throw new Error(`agency's passport: ${v.errors.join('; ')}`);
  if (v.claims[AGENCY_CLAIM] !== o.agency) throw new Error('this is the wrong agency');
  if (t.service !== o.service || t.fee.amount !== o.fee.amount || t.fee.currency !== o.fee.currency) throw new Error('the fee or the service is not as in the catalog');
  if (!t.court) return { agency: a.author, url: a.url, quote, terms: t };
  // the court is a government body from the same registry; its appeal rules are in its quote
  const cq = await agent.deals.requestQuote(t.court.did, t.court.url, {});
  const ct = cq.terms as unknown as CourtQuoteTerms;
  const cv = verifyCredentialBundle(ct.credential, t.court.did, (await agent.trust()).view);
  if (!cv.ok || cv.claims[AGENCY_CLAIM] !== COURT) throw new Error('the court for appeals is not a court');
  return { agency: a.author, url: a.url, quote, terms: t, court: { did: t.court.did, url: t.court.url, quote: cq, terms: ct } };
}

/** A document for a requirement: our own, of the required type, not expired; the most recent one. */
function pick(agent: Agent, r: Requirement): HeldDocument {
  const h = agent.documents.list(r.type).filter(x => Date.parse(x.document.expires_at) > Date.now()).sort((a, b) => b.document.issued_at.localeCompare(a.document.issued_at))[0];
  if (!h) throw new Error(`no document ${r.type}`);
  return h;
}

/** File an application: the passport (person, anchor) and the required documents, only the required fields, all sealed to the agency. */
export async function apply(agent: Agent, s: CheckedService, o: { chain: ChainRef }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const c = agent.credentialState();
  if (!c?.credential || !c.disclosures) throw new Error('the applicant has no passport');
  const documents: DocumentPresentation[] = s.terms.requires.map(r => agent.documents.present(pick(agent, r).document.id, r.fields));
  const ref = `gov:${s.quote.id}`, me = agent.dealKey(ref);
  const terms = {
    service: s.terms.service,
    application: await seal({ credential: { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['human', 'anchor']) }, documents } as unknown as Json, [s.agency]),
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: s.terms.fee.currency, plan: govPlan(s.terms.term_ms, s.court?.terms.rules),
      keys: { applicant: me, agency: s.terms.deal_key, ...(s.court ? { court: s.court.terms.deal_key } : {}) }, pay_to: { applicant: agent.payTo(), agency: s.terms.pay_to } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { applicant: agent.did, agency: s.agency, ...(s.court ? { court: s.court.did } : {}) }, terms,
    quotes: [s.quote, ...(s.court ? [s.court.quote] : [])], urls: { [s.agency]: s.url, ...(s.court ? { [s.court.did]: s.court.url } : {}) } });
  if (!res.ok) throw new Error(`the agency did not accept the application: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: s.terms.fee.amount, to: s.terms.pay_to }]);
  if (!f.ok) throw new Error(`the fee was not locked: ${f.error}`);
  return res.id;
}

/** Whether the document has been issued: the digest from the issued fact (null — not yet). */
export const issuedDigest = (agent: Agent, id: HashId): string | null =>
  ((agent.party?.deal(id)?.facts ?? []).find(x => x.event === 'issued' && x.role === 'agency')?.data as { about?: string } | undefined)?.about ?? null;

/** Collect the issued document: it must match the digest in the network. */
export async function collect(agent: Agent, s: CheckedService, id: HashId): Promise<HeldDocument> {
  const digest = issuedDigest(agent, id);
  if (!digest) throw new Error('the document has not been issued yet');
  await agent.fetchDocuments(s.agency, await agent.at(s.agency, s.url, id));
  const h = agent.documents.list(s.terms.doc_type).find(x => documentDigest(x.document) === digest);
  if (!h) throw new Error('the agency did not hand over the document whose digest is recorded in the network');
  return h;
}

/**
 * Watch for document revocation: the network sends the event to everyone, but only the one who has the document recognizes it by its tag.
 * Only a revocation by a signer of the document counts.
 */
export function onRevoked(agent: Agent, docs: () => Document[], fn: (d: Document, by: Did) => void): () => void {
  return agent.party!.client.on(e => {
    if (e.kind !== 'document' || e.state !== 'revoked') return;
    for (const d of docs()) if (statusTag(d) === e.tag && d.sigs.some(s => s.by === e.by)) fn(d, e.by as Did);
  }) as () => void;
}

/**
 * The checker (a bank, a venue, an employer): the document is shown by its holder, signed by the right agency, valid and not
 * revoked, according to the network at the moment of presentation. Returns the fields the holder has shown.
 */
export async function checkPresented(agent: Agent, p: DocumentPresentation, holder: Did, req: { type: string; agency: string; chain: ChainSource }): Promise<{ fields: Record<string, Json>; document: Document }> {
  const v = verifyDocumentPresentation(p, holder, (await agent.trust()).view);
  if (!v.ok) throw new Error(`document: ${v.errors.join('; ')}`);
  if (v.document.type !== req.type) throw new Error('wrong document');
  if (!v.signers.some(s => s.kind === 'organization' && s.claims[AGENCY_CLAIM] === req.agency)) throw new Error(`the document is not signed by agency ${req.agency}`);
  const r = await documentRevocation(req.chain, v.document);
  if (r) throw new Error('the document has been revoked');
  return { fields: v.fields, document: v.document };
}

/**
 * Appeal a refusal (ADR 0046): the complaint is a fact in the network within the appeal period (it stops the return of the fee), the case goes to the court.
 * The court's ruling arrives as a network event: upheld — the fee comes back, annulled — the agency issues the document.
 */
export async function appealRefusal(agent: Agent, id: HashId, s: CheckedService, reason: string) {
  if (!s.court) throw new Error('this service has no court for appeals');
  const refused = (agent.party?.deal(id)?.facts ?? []).find(f => f.event === 'refused' && f.role === 'agency');
  if (!refused) throw new Error('there is no refusal, so there is nothing to appeal');
  const f = await agent.deals.fact(id, 'appealed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'the network did not accept the complaint');
  const res = await request(agent.reach(s.court.did, s.court.url, id), agent.keys, createEnvelope(agent.keys, { to: s.court.did, type: 'gov.appeal', body: { agreement: id } }), 'gov.appeal');
  return res.body as { accepted: boolean; decide_within_ms: number };
}
