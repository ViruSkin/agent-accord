// Profile storage/v0: a file storage contract (spec 13 §Storage contract, ADR 0058). Roles: owner (pays), storage,
// arbiter. Proof deadlines are stages (spec 05 §Stages): each has its own payout to the storage. The storage itself
// proves possession by the deadline (spec 13 §Proof of storage) and reports it with the held_k fact carrying the proof hash;
// the payout comes when the owner has accepted (accepted_k) or the review period has passed without a dispute. Not proven by the deadline plus the window —
// the payout is cancelled and the money goes to the owner. The storage's deposit goes to the owner by an arbiter's ruling.
import { type ArbiterFeeCap, hashId, toB64u, canonicalBytes, type Did, type Json, type PossessionProof } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const STORAGE_PROFILE = 'storage/v0';
/** The payer locks up to 4 lines in one operation, hence up to 4 deadlines. */
export const MAX_CHECKS = 4;
export interface Money { amount: number; currency: string }
/** Deadlines are counted from locking the payment, ms; window — how long after a deadline to wait for the proof; review — the owner's silence. */
export interface StorageTimes { checks_ms: number[]; window_ms: number; review_ms: number }
export interface StorageQuoteTerms extends StorageTimes { blob: string; size: number; price_per_check: Money; stake: Money; arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; deal_key: Did; pay_to: ShieldedAddress }
export const ev = (e: 'held' | 'accepted' | 'stage', k: number) => `${e}_${k + 1}`;
export const proofHash = (p: PossessionProof) => hashId(p as unknown as Json);
/** Payout numbers: deadlines 0..n-1 — to the storage; n — the storage's deposit to the owner; n+1 — to the arbiter. */
export const PAYOUT = (n: number) => ({ stake: n, arbiter: n + 1 });

export function storagePlan(t: StorageTimes): PlanPublic {
  const n = t.checks_ms.length;
  if (n < 1 || n > MAX_CHECKS) throw new Error(`the number of deadlines must be from 1 to ${MAX_CHECKS}`);
  const disputed = { fact: 'disputed', by: 'owner' };
  const held = (k: number) => ({ fact: ev('held', k), by: 'storage' });
  const accepted = (k: number) => ({ any: [{ fact: ev('accepted', k), by: 'owner' }, { all: [{ after: { fact: ev('held', k), by: 'storage', ms: t.review_ms } }, { not: disputed }] }] });
  // the proof deadline is also a plan deadline: the network makes a block exactly at that time, and it is the beacon of the deadline (spec 12 §Beacon)
  const missed = (k: number) => ({ all: [{ deadline: { ms: t.checks_ms[k]! } }, { deadline: { ms: t.checks_ms[k]! + t.window_ms } }, { not: held(k) }, { not: disputed }] });
  const ruling = { fact: 'ruling', by: 'arbiter' };
  const settled = { all: [{ not: disputed }, ...t.checks_ms.map((_, k) => ({ any: [accepted(k), missed(k)] }))] };
  return {
    payer: 'owner',
    payouts: [
      ...t.checks_ms.map((_, k) => ({ to: 'storage', amount_from: { fact: 'ruling', by: 'arbiter', field: ev('stage', k) }, release: { any: [accepted(k), ruling] }, cancel: missed(k) })),
      // the storage's deposit goes to the owner only by an arbiter's ruling; without a dispute it returns once all deadlines are settled
      { to: 'owner', from_deposit: 'storage', amount_from: { fact: 'ruling', by: 'arbiter', field: 'owner' }, release: ruling, cancel: settled },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: settled },
    ],
    refund_all: { all: t.checks_ms.map((_, k) => missed(k)) },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));
