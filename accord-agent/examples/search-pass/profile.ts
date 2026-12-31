// Profile search-pass/v0: paying for a search subscription at an indexer through network escrow (spec 03 §Search subscription,
// ADR 0055). Roles: subscriber (pays), indexer. The indexer is paid on its "pass issued" fact; not issued in time —
// everything comes back. Not part of the framework: an indexer may accept payment in its own way.
import type { Did, Json, SearchPlan } from 'accord-core';
import { sameJson } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PASS_PROFILE = 'search-pass/v0';
export const PASS_ISSUE_MS = 10 * 60_000;
export function passPlan(): PlanPublic {
  const issued = { fact: 'issued', by: 'indexer' };
  return { payer: 'subscriber', payouts: [{ to: 'indexer', release: issued }], refund_all: { all: [{ deadline: { ms: PASS_ISSUE_MS } }, { not: issued }] } } as PlanPublic;
}
/** The indexer's quote: the whole tariff, which key the pass will be issued to, the deal key and the payment address. */
export interface PassQuoteTerms { plan: SearchPlan; holder: Did; after: string | null; deal_key: Did; pay_to: ShieldedAddress }
export interface PassPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
export const same = (a: unknown, b: unknown) => sameJson(a, b as Json);
