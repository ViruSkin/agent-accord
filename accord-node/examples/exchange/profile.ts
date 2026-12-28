// Profile exchange/v0 (accord-protocol/spec/domains/exchange): exchange of issuers' currencies. One deal — two currencies:
// the client's line to the exchanger and the exchanger's deposit as a line to the client. Both payouts depend on the exchanger's deposit, which
// provably meets the plan's hidden condition: the currency and amount to pay out (the network checks but does not see them). ADR 0087
// The same for both sides: copies in accord-node/examples/exchange and accord-agent/examples/exchange.
import { canonicalBytes, toB64u, type Did, type Json, type Cond } from 'accord-core';
import { condCommitment, assetField, hex, unhex, type PlanPublic, type ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'exchange/v0';
/** Registry claim in the exchanger's passport: a currency exchange license. */
export const FX_CLAIM = 'fx_license';
export interface Money { amount: number; currency: string }

/** Payout numbers: 0 — to the exchanger (the client's line), 1 — to the client (the exchanger's deposit). */
export const PAYOUT = { exchanger: 0, client: 1 } as const;
/** The longest term for the exchanger's deposit that the client's agent accepts: a longer term keeps the client's money waiting longer. */
export const MAX_DEPOSIT_MS = 10 * 60_000;

/** How much the client gets: give × rate_e6 / 10⁶, rounded down to an integer (in minor units of the exchanger's currency). */
export const getAmount = (give: number, rate_e6: number): number => Math.floor(give * rate_e6 / 1_000_000);

/** Hidden condition of the exchanger's deposit: at least get.amount in the currency get.currency; the salt comes from the quote. */
export const exchangeCommit = (get: Money, salt: string): string => hex(condCommitment(BigInt(get.amount), assetField(get.currency), unhex(salt)));

/**
 * Exchange plan: both payouts share one condition: an exchanger's deposit that provably meets the hidden condition (currency and
 * amount to pay out). No such deposit by deposit_ms — everything paid in goes back. The plan holds neither currencies nor amounts.
 */
export function exchangePlan(p: { deposit_ms: number; commit: string }): PlanPublic {
  const done: Cond = { deposited: { by: 'exchanger', min: 1, commit: p.commit } };
  return { payer: 'client',
    payouts: [{ to: 'exchanger', release: done }, { to: 'client', from_deposit: 'exchanger', release: done }],
    refund_all: { all: [{ deadline: { ms: p.deposit_ms } }, { not: done }] } };
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** An exchanger's pair: what it takes (give) and what it pays out (get), the rate and the limits on the client's amount. */
export interface Pair { give: string; get: string; rate_e6: number; min: number; max: number }

/** Exchanger's quote: both amounts, rate, deposit term, condition salt, passport with the license, deal key and address. */
export interface ExchangeQuoteTerms {
  give: Money; get: Money; rate_e6: number;
  plan: { deposit_ms: number };
  /** Salt of the hidden deposit condition (known only to the parties). */
  salt: string;
  /** The quote for which the exchanger holds the amount to pay out. */
  hold: string;
  credential: Json;
  deal_key: Did; pay_to: ShieldedAddress;
  /** Until when the payment must be in the network: later the rate and the amount are no longer held. */
  pay_by?: string;
}
export interface ExchangePayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
