// Profile repair/v0 (accord-protocol/spec/domains/repair, ADR 0108): repair of items and dry cleaning. The workshop holds someone else's item:
// the workshop's deposit for the declared value answers for it. The price comes after inspection: the client locks a limit, the workshop
// names a price, the client agrees or takes the item back for the inspection fee. Drop-off and return are meetings under an act.
// The same for both sides: copies in accord-node/examples/repair and accord-agent/examples/repair.
import { arbiterQuoteFee, commonArbiters, pickArbiter, verifyQuote, canonicalBytes, hashId, toB64u,
  type Did, type Json, type Offer, type Quote, type ArbiterFeeCap } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'repair/v0';
/** Payouts: the work (or inspection) to the workshop, the item's value to the client from the workshop's deposit, the arbiter's fee. */
export const PAYOUT = { work: 0, value: 1, arbiter: 2 } as const;
export const MT = { act: 'repair.act', estimate: 'repair.estimate' } as const;
export interface Money { amount: number; currency: string }

/** Terms from the lock: take in the item, return it or finish; from the fact: collect the finished item, object after return. */
export interface PlanParams { handover_ms: number; return_ms: number; pickup_ms: number; claim_ms: number }

export function repairPlan(p: PlanParams): PlanPublic {
  const met = (fact: string) => ({ cosigned: { fact, by: 'workshop', with: 'customer', near: true } });
  const handed = met('handed'), returned = met('returned');
  const disputed = { any: [{ fact: 'disputed', by: 'customer' }, { fact: 'disputed', by: 'workshop' }] };
  const ready = { fact: 'ready', by: 'workshop' };
  const accepted = { all: [returned, { fact: 'accepted', by: 'customer' }, { not: disputed }] };
  const silent = { all: [returned, { after: { fact: 'returned', by: 'workshop', ms: p.claim_ms } }, { not: disputed }] };
  // ready but the item is not collected: the work is paid, the item stays in storage and is given back on first demand
  const idle = { all: [handed, ready, { after: { fact: 'ready', by: 'workshop', ms: p.pickup_ms } }, { not: returned }, { not: disputed }] };
  // neither ready nor returned in time: the item is considered lost — its value goes to the client, the work is not paid
  const lost = { all: [handed, { deadline: { ms: p.return_ms } }, { not: returned }, { not: ready }, { not: disputed }] };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  return {
    payer: 'customer',
    payouts: [
      { to: 'workshop', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'price' }, { fact: 'ready', by: 'workshop', field: 'price' }], release: { any: [{ all: [ready, { any: [accepted, silent] }] }, idle, ruling] },
        // returned without calling it "ready" — nothing is owed
        cancel: { any: [lost, { all: [{ any: [accepted, silent] }, { not: ready }] }] } },
      { to: 'customer', from_deposit: 'workshop', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'value' }], release: { any: [lost, ruling] }, cancel: { any: [accepted, silent, idle] } },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { any: [accepted, silent, idle, lost] } },
    ],
    refund_all: { all: [{ not: handed }, { not: disputed }, { any: [{ deadline: { ms: p.handover_ms } }, { fact: 'cancel', by: 'customer' }, { fact: 'cancel', by: 'workshop' }] }] },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Act of taking in or returning an item: what it is, photos, defects noticed; at return — what was done. The hash is in the client's signature. */
export interface Act { kind: 'handover' | 'return'; item: string; photos: string[]; defects: string[]; done?: string; at: string }
export const actHash = (a: Act): string => hashId(a as unknown as Json);

/** What the workshop named after inspection: what to do, price, ready time. No more than the limit from the quote. */
export interface Estimate { work: string; price: number; ready_by: string }
export const estimateHash = (e: Estimate): string => hashId(e as unknown as Json);

export interface QuoteTerms {
  item: string; work: string; limit: Money; inspection: Money; value: Money; plan: PlanParams;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true; deal_key: Did; pay_to: ShieldedAddress;
}
export interface RepairPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }

// ---------- arbiter (required) ----------

export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
export function drawArbiter(input: { lists: Did[][]; caps: ArbiterFeeCap[]; fees: Map<Did, number>; seed: string }): { pool: Did[]; pick: Did | null } {
  const pool = commonArbiters(...input.lists);
  const eligible = pool.filter(d => input.fees.has(d) && input.caps.every(c => input.fees.get(d)! <= c.max));
  return { pool, pick: pickArbiter(eligible, input.seed) };
}
export function checkArbiter(offer: Offer, myQuote: Quote, mine: Did[]): number {
  const t = offer.terms as Record<string, Json>, qt = myQuote.terms as unknown as QuoteTerms;
  const fees = new Map<Did, number>();
  for (const q of (t.arbiter_quotes ?? []) as unknown as Quote[]) {
    const v = verifyQuote(q, { to: offer.author });
    if (!v.ok) throw new Error(`arbiter quote: ${v.errors.join('; ')}`);
    if (fees.has(q.issuer)) throw new Error('two quotes from one arbiter');
    fees.set(q.issuer, arbiterQuoteFee(q));
  }
  const { pool, pick } = drawArbiter({ lists: [qt.arbiters, (t.arbiter_pool ?? []) as Did[]], caps: [qt.arbiter_fee_cap, (t.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as ArbiterFeeCap], fees, seed: myQuote.id });
  if (pool.some(d => !fees.has(d))) throw new Error('quotes from all common arbiters are required');
  if (!pick) throw new Error('we do not work without an arbiter, and there is no suitable common one');
  if (offer.roles.arbiter !== pick) throw new Error('the arbiter must be drawn by lot among the common ones');
  if (!mine.includes(pick)) throw new Error('the arbiter is not on our list');
  return fees.get(pick)!;
}
