// Profile bond/v0: an author's bond to a venue, with complaints through an arbiter. Shared by any venue that needs an author to have
// something at stake behind a record: a listing on a board (ADR 0018), an eyewitness fact in the news (ADR 0020). Not part of the framework:
// it can be done this way, but every venue is free to do it differently.
//
// Roles: author — puts up the bond, host — the venue (an indexer or a node), arbiter — drawn by lot from the common ones.
//   — No complaints: the bond returns to the author by itself, once the record is withdrawn, the venue releases it, or the term ends.
//   — A complaint: the venue decides whether it is worth a case, puts up the arbiter fee as its own deposit and reports a dispute. From that
//     moment the bond does not return by itself until the arbiter rules.
//   — The arbiter rules: how much of the author's bond goes to the venue (host), whose deposit pays the arbiter (forfeit).
//     If the author is right, the venue gets nothing and pays the arbiter. If the author is wrong, the venue gets the author's bond.
// The venue cannot take the bond on its own: there is no ruling without a dispute, and a dispute costs the venue the arbiter fee.
import type { Did, Json } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const BOND_PROFILE = 'bond/v0';
/** Plan payouts: from the author's bond to the venue (by ruling), the arbiter fee from the parties' deposits. */
export const BOND_PAYOUT = { host: 0, arbiter: 1 } as const;
/** A complaint to the venue about a record backed by a bond. */
export const MT_BOND_COMPLAINT = 'bond.complaint';
export const MT_BOND_COMPLAINT_OK = 'bond.complaint.ok';

export interface Money { amount: number; currency: string }
/** The venue's bond rules: how much, for how long, what arbiter fee the venue is ready to risk. */
export interface BondRules { deposit: Money; term_ms: number; arbiter_fee_max: number }
/** What the venue states in a bond quote. arbiters — which arbiters it trusts (the draw is among those in common with the author). */
export interface BondQuoteTerms { what: Json; deposit: Money; term_ms: number; arbiters: Did[]; arbiter_fee_max: number; deal_key: Did; pay_to: ShieldedAddress; rules?: Json }

/** A complaint: about which record, what is wrong, evidence. The venue sees it; it goes to the arbiter if the venue opens a dispute. */
export interface Complaint { id: string; from: Did; about: string; bond: string | null; text: string; evidence: string[]; at: string; status: 'new' | 'disputed' | 'upheld' | 'rejected' | 'dismissed' }

export function bondPlan(term_ms: number): PlanPublic {
  const disputed = { fact: 'disputed', by: 'host' };
  const calm = (c: unknown) => ({ all: [c, { not: disputed }] });
  const back = { any: [calm({ fact: 'withdrawn', by: 'author' }), { fact: 'released', by: 'host' }, calm({ deadline: { ms: term_ms } })] };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  return {
    payer: 'author',
    payouts: [
      { to: 'host', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'host' }], release: ruling },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: back },
    ],
    refund_all: back,
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
/** The arbiter draw for a bond is seeded by the venue's quote: neither the author nor the venue makes the choice. */
export const bondSeed = (hostQuote: string) => `bond|${hostQuote}`;
