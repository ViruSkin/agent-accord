// Profile gov/v0 (accord-protocol/spec/domains/gov): government services — certificates, extracts, permits. The applicant
// pays the state fee into escrow, the agency issues the document within the statutory term; if it does not, the fee comes back by itself, and the delay
// stays in the network. The applicant presents documents from other agencies that the service needs — no paper and no visits.
// The agency may revoke a document (spec 09 §Document revocation); what was issued on the basis of a revoked one is revoked after it.
// The same for both sides: copies in accord-node/examples/gov and accord-agent/examples/gov. ADR 0039
import { canonicalBytes, toB64u, type Did, type Json, type Credential, type Disclosure, type DocumentPresentation } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'gov/v0';
/** Claim in the organization passport: which agency this is (business, fire, health…). Given by the state registry. */
export const AGENCY_CLAIM = 'agency';
export interface Money { amount: number; currency: string }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/** Which document the service needs: its type, which agency must have signed it and which fields to show (only those). */
export interface Requirement { type: string; agency: string; fields: string[] }
/** An agency service: what it issues, state fee, statutory term, document validity, what must be presented. */
export interface GovService { code: string; title: string; doc_type: string; fee: Money; term_ms: number; ttl_ms: number; requires: Requirement[] }

/**
 * Plan: the fee goes to the agency when it has issued the document (the fact issued, about — the document digest). Everything back — if by the
 * statutory term there is no document or the agency refused (the fact refused with a reason).
 */
export function govPlan(term_ms: number, appeal?: AppealRules): PlanPublic {
  const issued = { fact: 'issued', by: 'agency' };
  if (!appeal) return {
    payer: 'applicant',
    payouts: [{ to: 'agency', release: issued }],
    refund_all: { any: [{ all: [{ deadline: { ms: term_ms } }, { not: issued }] }, { all: [{ fact: 'refused', by: 'agency' }, { not: issued }] }] },
  } as PlanPublic;
  // with an appeal (ADR 0046): a refusal returns the fee not at once but when the appeal term has passed without an appeal; an appeal waits for the court
  const appealed = { fact: 'appealed', by: 'applicant' }, upheld = { fact: 'upheld', by: 'court' }, annulled = { fact: 'annulled', by: 'court' };
  return {
    payer: 'applicant',
    payouts: [{ to: 'agency', release: issued }],
    refund_all: { any: [
      { all: [{ deadline: { ms: term_ms } }, { not: issued }, { not: appealed }] },
      { all: [{ fact: 'refused', by: 'agency' }, { after: { fact: 'refused', by: 'agency', ms: appeal.appeal_ms } }, { not: appealed }, { not: issued }] },
      { all: [upheld, { not: issued }] },
      // the court overturned the refusal but the agency did not issue in time — the fee goes back, the failure to comply stays in the network
      { all: [annulled, { after: { fact: 'annulled', by: 'court', ms: appeal.redo_ms } }, { not: issued }] },
      // the court did not decide in time — the fee goes back
      { all: [appealed, { after: { fact: 'appealed', by: 'applicant', ms: appeal.court_ms } }, { not: upheld }, { not: annulled }, { not: issued }] },
    ] },
  } as PlanPublic;
}

/** Appeal rules are law, the court states them in its quote: term to appeal after a refusal, term to decide, term to comply. */
export interface AppealRules { appeal_ms: number; court_ms: number; redo_ms: number }
/** Court quote: its passport (organization with agency = 'court'), rules, role key. */
export interface CourtQuoteTerms { rules: AppealRules; credential: BundleT; deal_key: Did }
export const COURT = 'court';
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Agency quote: the service with its state fee (open — it is law), the term, what to present, the agency's passport. */
export interface AgencyQuoteTerms { service: string; title: string; doc_type: string; fee: Money; term_ms: number; requires: Requirement[]; credential: BundleT; deal_key: Did; pay_to: ShieldedAddress;
  /** The court where refusals of this agency are appealed (by law — by location), and its address. */
  court?: { did: Did; url: string } }
export interface GovPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
/** What the applicant puts into the offer (sealed for the agency): passport and presented documents. */
export interface Application { credential: BundleT; documents: DocumentPresentation[] }
