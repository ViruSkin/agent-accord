// Profile insurance/v0 (accord-protocol/spec/domains/insurance, ADR 0170): insurance of a thing, a home or a trip. The policy is a deal: the premium
// is locked at once and goes to the insurer period by period; what is left comes back when the policy is given up. The insurer does not freeze
// the limit: it stands in its reserve behind promises (ADR 0169). A claim is a proof the parties agreed on beforehand — a fact posted by somebody
// independent or a document of an assessor; the sum follows from the rules of the policy, and both sides count it the same way.
// The same for both sides: copies in accord-insurer/examples/policy and accord-agent/examples/insurance.
import { canonicalString, type ArbiterFeeCap, type Did, type HashId, type Json, type Offer, type Quote } from 'accord-core';
import { checkLot, type ArbiterRules, type ArbiterSeat, type PlanPublic, type ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'insurance/v0';
/** Registry claim in the insurer's passport. */
export const INSURER_CLAIM = 'insurance_license';
/** The document of an assessor: which policy, what has happened and when, the damage. Bound to one policy: it cannot be paid twice. */
export const DAMAGE_DOC = 'insurance.damage';
export interface Money { amount: number; currency: string }
export interface DamageFields { policy: HashId; kind: string; at: string; damage: Money }

/** What is insured against, what proves it and what is paid. */
export type Rule = { kind: string } & (
  /** A common fact (spec 12): posted by this participant, its field is at least min — a fixed sum. */
  | { posted: { by: Did; topic: HashId; field: string; min: number }; pays: number }
  /** A document of one of these assessors: the damage above the deductible. */
  | { assessors: Did[]; deductible: number });
/** The premium is parts equal sums, one for each period; cover_ms — for the insurer to confirm the cover; claim_ms — to dispute after the end. */
export interface PlanParams { parts: number; period_ms: number; cover_ms: number; claim_ms: number }
/** The payer locks no more than four lines at once. */
export const MAX_PARTS = 4;

export interface PolicyTerms {
  what: 'policy'; object: string; rules: Rule[]; limit: Money; premium: Money; plan: PlanParams;
  /** The insurer's stake behind its promises (ADR 0169). */
  reserve: string; credential: Json;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true; deal_key: Did; pay_to: ShieldedAddress;
}
/** The insurer's decision on a claim: a quote it has signed. */
export interface PayoutTerms { what: 'payout'; policy: HashId; ref: string; amount: Money; deal_key: Did; pay_to: ShieldedAddress }
export interface Claim { policy: HashId; kind: string; /** The assessor's document, for a rule with assessors. */ document?: Json }

export const PAYOUT = { part: (k: number) => k, contested: (p: PlanParams) => p.parts, arbiter: (p: PlanParams) => p.parts + 1 } as const;
export function policyPlan(p: PlanParams): PlanPublic {
  const disputed = { fact: 'disputed', by: 'insured' }, ruling = { fact: 'ruling', by: 'arbiter' }, gone = { fact: 'cancel', by: 'insured' }, covered = { fact: 'covered', by: 'insurer' };
  const over = { all: [{ deadline: { ms: p.parts * p.period_ms + p.claim_ms } }, { not: disputed }] };
  return {
    payer: 'insured',
    payouts: [
      // a period that has begun is paid, the ones after giving the policy up come back; a ruling ends the policy: it names what is due for each period left
      ...Array.from({ length: p.parts }, (_, k) => ({ to: 'insurer', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'premium' }], release: { any: [{ all: [covered, { deadline: { ms: k * p.period_ms } }] }, ruling] }, cancel: { all: [covered, gone] } })),
      { to: 'insured', from_deposit: 'insurer', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'claim' }], release: ruling, cancel: over },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: over },
    ],
    refund_all: { all: [{ not: covered }, { any: [{ deadline: { ms: p.cover_ms } }, gone, { fact: 'cancel', by: 'insurer' }] }] },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
/** The payment of a claim: once locked, it is the insured's in the same block. */
export const payoutPlan = (): PlanPublic => ({ payer: 'insurer', payouts: [{ to: 'insured', release: { deadline: { ms: 0 } } }], refund_all: { fact: 'refund', by: 'insured' } }) as PlanPublic;
export const same = (a: unknown, b: unknown) => canonicalString(a as Json) === canonicalString(b as Json);

/** From when until when the policy covers. cancelled — when it was given up: the period paid for lasts to its end. */
export function coverOf(p: PlanParams, funded_at: number, covered_at: number, cancelled?: number): { from: number; until: number } {
  const end = funded_at + p.parts * p.period_ms;
  return { from: covered_at, until: cancelled === undefined ? end : Math.min(end, funded_at + (Math.floor(Math.max(0, cancelled - funded_at) / p.period_ms) + 1) * p.period_ms) };
}
/** What is owed by the rules for something that happened at this time, with paid already paid. The reason, if nothing. */
export function owed(t: PolicyTerms, rule: Rule, proof: { at: number; value: number }, cover: { from: number; until: number }, paid: number): { amount: number; reason?: string } {
  if (proof.at < cover.from || proof.at >= cover.until) return { amount: 0, reason: 'it did not happen while the policy covered' };
  const sum = 'posted' in rule ? (proof.value >= rule.posted.min ? rule.pays : 0) : Math.max(0, proof.value - rule.deductible);
  if (!sum) return { amount: 0, reason: 'posted' in rule ? 'less than the policy pays for' : 'the damage is within the deductible' };
  const amount = Math.min(sum, t.limit.amount - paid);
  return amount > 0 ? { amount } : { amount: 0, reason: 'the limit of the policy is used up' };
}
export function rulesError(rules: Rule[]): string | null {
  if (!rules.length || new Set(rules.map(r => r.kind)).size !== rules.length) return 'rules: different kinds';
  return rules.every(r => 'posted' in r ? r.pays > 0 && Number.isSafeInteger(r.pays) : r.assessors.length > 0 && r.deductible >= 0 && Number.isSafeInteger(r.deductible)) ? null : 'rules: what proves it and what is paid';
}

export interface Payment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
export function checkArbiter(offer: Offer, myQuote: Quote, mine: Did[]): ArbiterSeat {
  const seat = checkLot(offer, [myQuote.terms as unknown as ArbiterRules], mine, DEFAULT_FEE_CAP);
  if (!seat) throw new Error('we do not work without an arbiter, and there is no suitable common one');
  return seat;
}
