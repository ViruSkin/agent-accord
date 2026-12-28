// Profile hire/v0 (accord-protocol/spec/domains/hire): hiring and qualifications. Diplomas, licenses and work references are
// holder documents, issued as a batch of copies to one-time keys (spec 09 §Unlinkability): each employer gets
// its own copy and its own one-time application key, only the needed fields. Putting together everything they received, two employers cannot tell
// that the same person applied. A license revocation is a network event. The same for both sides: copies in
// accord-node/examples/hire and accord-agent/examples/hire. ADR 0040
import { canonicalBytes, utf8, concat, signBytes, verifyBytes, toB64u, fromB64u, hashId, type Did, type Json, type KeyPair, type DocumentPresentation, type Credential, type Disclosure } from 'accord-core';

export const PROFILE = 'hire/v0';
export const DOC = { diploma: 'hire.diploma', license: 'hire.license', reference: 'hire.reference' } as const;
/** Claims in the organization passport: who may sign diplomas and licenses. */
export const ISSUER_CLAIM = { [DOC.diploma]: 'education', [DOC.license]: 'licensing', [DOC.reference]: 'organization' } as Record<string, string>;
export interface Money { amount: number; currency: string }
export interface Geo { lat_e6: number; lon_e6: number }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/** What the vacancy requires: document type, which fields to show and which values they must equal. */
export interface Requirement { type: string; fields: string[]; match: Record<string, Json> }
export interface Vacancy { code: string; title: string; field: string; salary_from: Money; location: Geo; remote: boolean; requires: Requirement[] }

/** Challenge for the holder proof in an application: bound to the vacancy and the application key — nobody else's application can use it. */
export const applyChallenge = (vacancy: string, applicant: Did) => hashId({ vacancy, applicant });
/** An application: from a one-time key; document copies and holder proofs by their keys — for this employer and challenge. */
export interface Application { vacancy: string; documents: { presentation: DocumentPresentation; proof: string }[] }

/** Application link to the person at hiring: the person's did signs the application key — the employer knows it is the same person. */
const LINK_DOMAIN = 'accord/hire-link/v0\n';
const linkBytes = (application: Did, person: Did, employer: Did) => concat(utf8(LINK_DOMAIN), canonicalBytes({ application, person, employer } as Json));
export const signLink = (appKeys: KeyPair, person: Did, employer: Did) => toB64u(signBytes(appKeys, linkBytes(appKeys.did, person, employer)));
export const linkOk = (application: Did, person: Did, employer: Did, sig: string) => { try { return verifyBytes(application, fromB64u(sig), linkBytes(application, person, employer), { live: true }); } catch { return false; } };

/**
 * Work reference (ADR 0047): only these fields. No reason for leaving, no grades, no health, no salary — they
 * cannot be in the reference. Issued with the worker's consent: they see the draft and check it against their contract.
 */
export const REFERENCE_FIELDS = ['employer', 'position', 'field', 'from', 'to'] as const;
export const MT_REFERENCE = 'hire.reference';
export function referenceErrors(fields: Record<string, Json>): string[] {
  const extra = Object.keys(fields).filter(k => !(REFERENCE_FIELDS as readonly string[]).includes(k));
  const missing = REFERENCE_FIELDS.filter(k => typeof fields[k] !== 'string');
  return [...extra.map(k => `a work reference must not contain "${k}"`), ...missing.map(k => `missing field ${k}`)];
}

/** Quote for a job offer — only for a shortlisted application: the salary is sealed for the two of them. */
export interface JobOfferTerms { vacancy: string; application: Did; title: string; salary: Json; start: string; trial_days: number }
