// The rules of the deal, the same for both sides: a job for a fee. A profile is what the parties must agree on beforehand: roles, facts, payment.
import { canonicalString, hashId, type Did, type Json } from '../../../accord-core/src/index.ts';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'example.job/v0';
export const MT_RESULT = 'example.job.result';

/**
 * The network carries this plan out by itself. The money goes to the worker when the customer accepts the result, or a minute after
 * "done" if the customer keeps silent. Not done in five minutes — everything goes back to the customer.
 */
export const plan: PlanPublic = {
  payer: 'customer',
  payouts: [{ to: 'worker', release: { any: [{ fact: 'accepted', by: 'customer' }, { after: { fact: 'done', by: 'worker', ms: 60_000 } }] } }],
  refund_all: { all: [{ deadline: { ms: 300_000 } }, { not: { fact: 'done', by: 'worker' } }] },
};
export interface QuoteTerms { job: string; price: { amount: number; currency: string }; deal_key: Did; pay_to: ShieldedAddress }
export interface Payment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
export const same = (a: unknown, b: unknown) => canonicalString(a as Json) === canonicalString(b as Json);
/** The network sees only the digest of the result, the result itself goes to the customer directly. */
export const digest = (result: string) => hashId(result);
