// Profile savings/v0 (accord-protocol/spec/domains/savings, ADR 0171): a deposit in a bank with interest and a guarantee fund. One deal of three: the
// saver gives the money, the bank puts it back with interest into the same deal in time, the fund puts in the guaranteed sum if the bank has not.
// What each of them has to put in is a hidden condition the network checks. The bank and the fund do not freeze the money: both have a reserve
// behind promises (ADR 0169).
// The same for both sides: copies in accord-node/examples/savings and accord-agent/examples/savings.
import { canonicalString, type Cond, type Did, type Json } from 'accord-core';
import { assetField, condCommitment, hex, unhex, type PlanPublic, type ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'savings/v0';
/** Registry claims in the passports. */
export const BANK_CLAIM = 'bank_license', FUND_CLAIM = 'guarantee_fund';
export interface Money { amount: number; currency: string }

/** 0 — the saver's money to the bank, 1 — it comes back from the bank, 2 — it comes back from the fund. */
export const PAYOUT = { principal: 0, bank: 1, fund: 2 } as const;
/** take_ms — for the bank and the fund to state their promises; term_ms — until it comes back; grace_ms — how late the bank may be, also after an early withdrawal; fund_ms — for the fund to pay after that. */
export interface PlanParams { take_ms: number; term_ms: number; grace_ms: number; fund_ms: number }
export interface Commits { full: string; early: string; guaranteed: string }

export function savingsPlan(p: PlanParams, c: Commits): PlanPublic {
  // the bank gets the money only when both it and the fund have stated their promise on the network
  const taken: Cond = { all: [{ fact: 'taken', by: 'bank' }, { fact: 'guaranteed', by: 'fund' }] };
  const dep = (by: string, commit: string): Cond => ({ deposited: { by, min: 1, commit } });
  // nothing comes back that was not taken: a deposit made too early returns to whoever made it
  const back: Cond = { all: [taken, { any: [dep('bank', c.full), { all: [{ fact: 'withdraw', by: 'saver' }, dep('bank', c.early)] }] }] }, fund: Cond = { all: [taken, dep('fund', c.guaranteed)] };
  const over: Cond = { deadline: { ms: p.take_ms + p.term_ms + p.grace_ms + p.fund_ms } };
  return { payer: 'saver',
    payouts: [
      { to: 'bank', release: taken },
      { to: 'saver', from_deposit: 'bank', release: back, cancel: { any: [fund, over] } },
      { to: 'saver', from_deposit: 'fund', release: fund, cancel: { any: [back, over] } },
    ],
    refund_all: { all: [{ not: taken }, { any: [{ deadline: { ms: p.take_ms } }, { fact: 'cancel', by: 'saver' }] }] } } as PlanPublic;
}
/** When the bank must have returned the money: by the term, or grace after an early withdrawal if that is sooner. */
export const dueAt = (p: PlanParams, taken_at: number, withdrawn_at?: number) => Math.min(taken_at + p.term_ms, withdrawn_at ?? Infinity) + p.grace_ms;

export interface BankTerms { what: 'deposit'; principal: Money; /** With interest: at the term and if withdrawn early. */ full: number; early: number; plan: PlanParams; salts: { full: string; early: string };
  reserve: string; credential: Json; deal_key: Did; pay_to: ShieldedAddress }
export interface FundTerms { what: 'guarantee'; bank: Did; /** The most the fund pays for one deposit. */ limit: Money; salt: string; reserve: string; credential: Json; deal_key: Did; pay_to: ShieldedAddress }
export const guaranteedOf = (b: BankTerms, f: FundTerms) => Math.min(b.full, f.limit.amount);
const commit = (amount: number, currency: string, salt: string) => hex(condCommitment(BigInt(amount), assetField(currency), unhex(salt)));
export const commitsOf = (b: BankTerms, f: FundTerms): Commits => ({ full: commit(b.full, b.principal.currency, b.salts.full), early: commit(b.early, b.principal.currency, b.salts.early), guaranteed: commit(guaranteedOf(b, f), b.principal.currency, f.salt) });
export const interest = (amount: number, rate_bp: number) => amount + Math.floor(amount * rate_bp / 10_000);
export const same = (a: unknown, b: unknown) => canonicalString(a as Json) === canonicalString(b as Json);
export interface Payment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
