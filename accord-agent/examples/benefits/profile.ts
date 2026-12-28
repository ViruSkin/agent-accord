// Profile benefits/v0 (accord-protocol/spec/domains/benefits, ADR 0124): the state pays people — a child benefit, a disability allowance, a
// pension; in money or in shares: a person builds up property of their own instead of a promise. The right is a document; one person gets
// one payment per program and period. The person's agent comes for it itself.
// The same for both sides: copies in accord-node/examples/benefits and accord-agent/examples/benefits.
import { canonicalString, type Credential, type Did, type Disclosure, type Json } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'benefits/v0';
/** A public record of the agency: how much a program has paid out in a period, without people. */
export const REPORT = 'benefits.report';
export type BundleT = { credential: Credential; disclosures: Disclosure[] };
/** The document that gives the right: its type, whose signature is accepted, which fields are shown and what they must equal. Nothing else is asked. */
export interface Right { type: string; issuers: Did[]; fields: string[]; match: Record<string, Json> }
/** unit — an ISO 4217 currency or an ISIN: the payment in shares is the same payment. */
export interface Program { code: string; title: string; unit: string; amount: number; from: string; period_ms: number; right: Right }
export const periodStart = (p: Program, k: number) => Date.parse(p.from) + k * p.period_ms;
export const periodAt = (p: Program, at: number) => Math.floor((at - Date.parse(p.from)) / p.period_ms);

/** The agency's quote: the program, the period, the passport of the agency — the person's documents go only after it is checked. */
export interface BenefitTerms { program: Program; period: number; credential: Json; deal_key: Did; pay_to: ShieldedAddress }
/** What the person shows, sealed for the agency: the passport (a person, the anchor) and the document with only the required fields. */
export interface Claim { credential: Json; right: Json }

/** The money goes to the person at once: once locked, nothing depends on the agency. */
export const benefitPlan = (): PlanPublic => ({ payer: 'agency', payouts: [{ to: 'person', release: { deadline: { ms: 0 } } }], refund_all: { fact: 'refund', by: 'person' } }) as PlanPublic;
export const sameJson = (a: unknown, b: unknown) => canonicalString(a as Json) === canonicalString(b as Json);
export interface BenefitPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
export interface Report { program: string; period: number; unit: string; payments: number; total: number }
