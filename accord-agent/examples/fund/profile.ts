// Profile fund/v0 (accord-protocol/spec/domains/fund): "all or nothing" fundraising. Each pledge is a separate deal
// between a participant and the organizer; all of them refer to a network group by amount: at the moment of decision the network adds up the
// admitted pledges — at least the goal is reached, and the money goes to the organizer; if not — it goes back to everyone by itself. ADR 0089
// Post-campaign award: the organizer chooses the executor once the goal is reached — the pledges move straight into one
// pooled deal with the executor (ADR 0094), bypassing the organizer's wallet; not chosen in time — back to everyone. The move is hidden
// (ADR 0095): the network does not see which pledges make up the deal.
// The same for both sides: copies in accord-node/examples/fund and accord-agent/examples/fund.
import { canonicalBytes, toB64u, hashId, type Did, type Json, type Cond } from 'accord-core';
import type { PlanPublic, ShieldedAddress, NoteCipher } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'fund/v0';
export interface Money { amount: number; currency: string }

/**
 * Campaign: goal (amount and currency), smallest pledge, moment of decision by network time (ms since the epoch). withdraw_until —
 * until when withdrawing returns the pledge: later it does not, so that the organizer has time to prove the goal again before the decision.
 */
export interface Campaign { code: string; title: string; target: Money; min_pledge: number; withdraw_until: number; decide_at: number; award?: Award }
/**
 * Post-campaign award: before until the organizer names the executor, the pledges move into deals with it; the work is due by
 * finish_by. The money never reaches the organizer.
 */
export interface Award { until: number; finish_by: number;
  /** How many ms after award a participant has for the hidden move; not moved (award does not follow the profile) — they take it back. */
  move_ms: number }

/**
 * Pledge plan: goal reached — to the organizer; not reached (or the pledge was not admitted) — back; withdrawn before withdraw_until — back.
 * With a post-campaign award: to the organizer — only if the participant gave it (`release`); after the organizer's `award` — a move
 * into the deal with the executor; goal reached but not moved by award.until — back.
 */
export function pledgePlan(group: string, withdraw_until: number, award?: Award): PlanPublic {
  const reached: Cond = { group: { id: group, outcome: 'reached' } }, failed: Cond = { group: { id: group, outcome: 'failed' } };
  const payout = award
    ? { to: 'organizer', release: { all: [reached, { fact: 'release', by: 'backer' }] } as Cond, cancel: { all: [reached, { time: { at: award.until } }] } as Cond, move: { fact: 'award', by: 'organizer', hidden: { within: award.move_ms } } }
    : { to: 'organizer', release: reached };
  return { payer: 'backer', payouts: [payout],
    refund_all: { any: [failed, { all: [{ fact: 'cancel', by: 'backer' }, { not: { time: { at: withdraw_until } } }, { not: reached }, { not: failed }] }] } };
}
/**
 * The campaign's pooled deal with the executor (ADR 0094): the pledges of all participants move into one deal;
 * all lines go to the executor when the organizer accepts the work (`accepted`); not accepted by finish_by or marked
 * `failed` — each participant gets their pledge back.
 */
export function contractPlan(finish_by: number): PlanPublic {
  const accepted: Cond = { fact: 'accepted', by: 'organizer' };
  return { payer: 'organizer', payouts: [{ to: 'executor', pool: true, release: accepted }],
    refund_all: { any: [{ fact: 'failed', by: 'organizer' }, { all: [{ time: { at: finish_by } }, { not: accepted }] }] } };
}
/** The campaign's pooled deal: the id comes from the campaign group; the keys are the organizer's (from award) and the executor's. */
export const contractId = (group: string) => hashId({ award: group } as unknown as Json);
export const contractKeys = (organizer: Did, executor: Did) => ({ executor, organizer });
export const contractTerms = (finish_by: number, keys: Record<string, Did>) => hashId({ plan: contractPlan(finish_by), keys } as unknown as Json);
/** The executor in award: organization passport, deal key, payout address. */
export interface Executor { did: Did; key: Did; pay_to: ShieldedAddress; credential: Json }
/**
 * The fact award (hidden move, ADR 0095): the network gets only the destination hash; the participant gets, encrypted with their deal key
 * for the pledge: the executor, the organizer's key in the deal, the deal, the hash of its plan and keys, the hash salt.
 */
export interface AwardData { moves: [{ commit: string }]; sealed: NoteCipher }
export interface AwardSecret { executor: Executor; organizer_key: Did; escrow: string; terms: string; salt: string }
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Organizer's quote: campaign, network group, deal key and address. */
export interface FundQuoteTerms { campaign: Campaign; group: string; deal_key: Did; pay_to: ShieldedAddress }
/**
 * The pledge in the deal terms: the amount and the salt of the hidden lock condition. Only the organizer knows them: from them it builds
 * the proof of the group sum (spec 12 §Groups) — the network does not see the amounts.
 */
export interface Pledge { amount: number; salt: string }
export interface FundPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
