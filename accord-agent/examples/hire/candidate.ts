// Hiring at a person's agent (profile hire/v0, ADR 0040): diplomas and licenses come as copy batches to one-time keys;
// each employer gets a separate unused copy, a separate one-time application key and only the fields the vacancy
// requires. When copies run out, the agent itself asks the issuer for new ones. When hired, the person links the application to themselves and
// shows the passport; until then the employer does not know who they are.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hashId, request, createEnvelope, HttpChannel, unseal, seal, isSealed, selectDisclosures, type Did, type Json, type HeldDocument, type HashId, type KeyPair, type Quote, writeJson } from 'accord-core';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, DOC, MT_REFERENCE, referenceErrors, applyChallenge, signLink, signCardLink, type Vacancy, type Application, type ShownDocument, type JobOfferTerms, type Money } from './profile.ts';

const MT_COPIES = 'hire.copies', MT_APPLY = 'hire.apply';
export interface Place { did: Did; url: string }
/** Record of copies: which copy was shown to whom (one copy — one checker). */
const usedFile = (a: Agent) => join(a.dir, 'hire-copies.json');
const used = (a: Agent): Record<string, Did> => existsSync(usedFile(a)) ? JSON.parse(readFileSync(usedFile(a), 'utf8')) : {};
const markUsed = (a: Agent, id: string, to: Did) => writeJson(usedFile(a), { ...used(a), [id]: to });
/** Where a document of this type comes from (so that copies can be requested). */
const sourcesFile = (a: Agent) => join(a.dir, 'hire-sources.json');
const sources = (a: Agent): Record<string, Place> => existsSync(sourcesFile(a)) ? JSON.parse(readFileSync(sourcesFile(a), 'utf8')) : {};

/** New one-time holder keys for copies. */
export const freshKeys = (agent: Agent, n: number) => Array.from({ length: n }, () => agent.holderKey(`copy:${crypto.randomUUID()}`));

/** Collect issued copies from the issuer; remember where this type of document comes from. */
export async function collectCopies(agent: Agent, issuer: Place, type: string) {
  const n = await agent.fetchDocuments(issuer.did, issuer.url);
  writeJson(sourcesFile(agent), { ...sources(agent), [type]: issuer });
  return n;
}
/** Ask the issuer for more copies to new keys (with own did, since the document was issued to it). */
export async function refill(agent: Agent, type: string, n = 3) {
  const src = sources(agent)[type];
  if (!src) throw new Error(`we do not know who issued ${type}`);
  const res = await request(new HttpChannel(src.url), agent.keys, createEnvelope(agent.keys, { to: src.did, type: MT_COPIES, body: { type, keys: freshKeys(agent, n) } }), MT_COPIES);
  const s = (res.body as { sealed?: unknown }).sealed;
  if (!isSealed(s)) throw new Error('the copies must be sealed to us');
  return agent.documents.add(((await unseal(s, agent.keys)) as unknown as { documents: HeldDocument[] }).documents);
}
/** An unused copy of a document of this type; none — ask for new ones. */
async function freshCopy(agent: Agent, type: string): Promise<HeldDocument> {
  const pick = () => agent.documents.list(type).find(h => !used(agent)[h.document.id] && Date.parse(h.document.expires_at) > Date.now());
  let h = pick();
  if (!h) { await refill(agent, type); h = pick(); }
  if (!h) throw new Error(`no copy of ${type}`);
  return h;
}

/** One-time application key for a vacancy (separate for each employer and vacancy). */
const appKeys = (agent: Agent, employer: Did, vacancy: string) => agent.party!.dealKey(`apply:${employer}:${vacancy}`);

/** Show a document to one checker: a fresh copy, only these fields, a holder proof for them and this challenge. */
export async function showDocument(agent: Agent, type: string, fields: string[], to: Did, challenge: string): Promise<ShownDocument> {
  const h = await freshCopy(agent, type);
  markUsed(agent, h.document.id, to);
  return { presentation: agent.documents.present(h.document.id, fields), proof: agent.holderCode(h.document.id, to, challenge) };
}
/** Apply: fresh copies, only the required fields, holder proofs for this employer and this application. card — the card we were invited by. */
export async function applyTo(agent: Agent, employer: Place, v: Vacancy, o: { card?: KeyPair } = {}): Promise<{ status: string; application: Did }> {
  const k = appKeys(agent, employer.did, v.code), challenge = applyChallenge(v.code, k.did);
  const documents: Application['documents'] = [];
  for (const r of v.requires) documents.push(await showDocument(agent, r.type, r.fields, employer.did, challenge));
  const card = o.card ? { card: { did: o.card.did, sig: signCardLink(o.card, k.did, employer.did) } } : {};
  const res = await request(new HttpChannel(employer.url), k, createEnvelope(k, { to: employer.did, type: MT_APPLY, body: { vacancy: v.code, documents, ...card } as unknown as Json }), MT_APPLY);
  return { status: String((res.body as { status?: unknown }).status), application: k.did };
}

/** Job offer: the person shows with their own did that the application is theirs (a signature by the application key). */
export async function jobOffer(agent: Agent, employer: Place, vacancy: string): Promise<{ quote: Quote; terms: JobOfferTerms; salary: Money }> {
  const k = appKeys(agent, employer.did, vacancy);
  const quote = await agent.deals.requestQuote(employer.did, employer.url, { application: k.did, link: signLink(k, agent.did, employer.did) });
  const terms = quote.terms as unknown as JobOfferTerms;
  return { quote, terms, salary: await unseal(terms.salary as never, agent.keys) as unknown as Money };
}
/** Accept: the contract, and the person's passport (only the person and the anchor) for the employer. */
export async function acceptJob(agent: Agent, employer: Place, o: { quote: Quote; terms: JobOfferTerms }): Promise<HashId> {
  const c = agent.credentialState();
  if (!c?.credential || !c.disclosures) throw new Error('there is no passport');
  const k = appKeys(agent, employer.did, o.terms.vacancy);
  const res = await agent.deals.propose({ profile: PROFILE, roles: { employee: agent.did, employer: employer.did }, quotes: [o.quote], urls: { [employer.did]: employer.url },
    terms: { vacancy: o.terms.vacancy, link: signLink(k, agent.did, employer.did),
      credential: await seal({ credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['human', 'anchor']) } as unknown as Json, [employer.did]) } as unknown as Json });
  if (!res.ok) throw new Error(`the employer did not accept: ${res.refusals.map(x => x.reason).join('; ')}`);
  return res.id;
}

/**
 * Work reference for a previous job (ADR 0047): the employer's draft is checked against the contract — only the profile's fields; position,
 * area and start as in the contract; the employer is the one the contract is with. Agreed — copies to own one-time keys.
 * Not agreed — an error and no reference (then a dispute).
 */
export async function takeReference(agent: Agent, employer: Place, contract: HashId, n = 2) {
  const ask = (body: Record<string, Json>) => request(new HttpChannel(employer.url), agent.keys, createEnvelope(agent.keys, { to: employer.did, type: MT_REFERENCE, body }), MT_REFERENCE);
  const draft = ((await ask({})).body as { draft?: Record<string, Json> }).draft ?? {};
  const errs = referenceErrors(draft);
  if (errs.length) throw new Error(errs.join('; '));
  const a = agent.deals.agreement(contract);
  if (!a || a.offer.roles.employer !== employer.did || a.offer.roles.employee !== agent.did) throw new Error('there is no contract with this employer');
  const qt = a.offer.quotes.find(x => x.issuer === employer.did)!.terms as unknown as JobOfferTerms;
  if (draft.position !== qt.title) throw new Error(`wrong position: "${String(draft.position)}", the contract says "${qt.title}"`);
  if (draft.from !== qt.start) throw new Error('the start of work is not as in the contract');
  if (!(Date.parse(String(draft.to)) >= Date.parse(qt.start))) throw new Error('the end is before the start');
  const res = await ask({ confirm: hashId(draft), keys: freshKeys(agent, n) });
  const s = (res.body as { sealed?: unknown }).sealed;
  if (!isSealed(s)) throw new Error('the copies must be sealed to us');
  const docs = ((await unseal(s, agent.keys)) as unknown as { documents: HeldDocument[] }).documents;
  agent.documents.add(docs);
  writeJson(sourcesFile(agent), { ...sources(agent), [DOC.reference]: employer });
  return draft;
}
