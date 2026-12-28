// Profile stocks/v0 (accord-protocol/spec/domains/stocks, ADR 0093): buying and selling securities by matching orders on a
// schedule (call-auction/v0, ADR 0092). An order is a deal between the investor, the venue and an arbiter: the terms hold only a digest,
// the order's cover (the buyer — money at the limit, the seller — securities) is locked from submission. After the result the cover
// moves (ADR 0094) straight into the settlement deal of each fill, "delivery versus payment": the buyer — money to the seller,
// the seller — securities as a deposit with a hidden condition (ADR 0087); both payouts at once. Not moved — a penalty from the cover.
// The same for both sides: copies in accord-node/examples/stocks and accord-agent/examples/stocks.
import { type ArbiterFeeCap, canonicalBytes, toB64u, hashId, verifyClosureCert, verifyCallResult, orderCommit, type Did, type Json, type Cond, type Fill, type CallResult, type CallOrder, type TrustedChain } from 'accord-core';
import { condCommitment, assetField, bindField, hex, type PlanPublic, type ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'stocks/v0';
/** Registry claim in the venue's passport: a market operator license. */
export const VENUE_CLAIM = 'venue_license';
/** Default cap on the arbiter's fee for an order. */
export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 10_000, max: 100_000 };
/** Order payout numbers: 0 — the cover (penalty to the venue, move into settlement), 1 — the arbiter's fee. */
export const ORDER_PAYOUT = { venue: 0, arbiter: 1 } as const;
/** Settlement payout numbers: 0 — money to the seller (the buyer's line), 1 — securities to the buyer (the seller's deposit). */
export const SETTLE_PAYOUT = { seller: 0, buyer: 1 } as const;

/**
 * The venue's quote for a period: what is traded (ISIN) and in which currency, close of submission, reveal window, settlement term,
 * penalty for a failed settlement (margin_bp of the cover, at least one unit), arbiters, deal key and address.
 */
export interface PeriodTerms {
  market: string; asset: string; currency: string; closes_at: string;
  reveal_window_ms: number; settle_ms: number;
  margin_bp: number;
  arbiters: Did[]; deal_key: Did; pay_to: ShieldedAddress; credential: Json;
}
/** Where to settle with the investor: the key of their role in the settlement deal and the address. */
export interface SettleTo { key: Did; pay_to: ShieldedAddress }

/** Order cover: the buyer — qty × limit in the period's currency, the seller — qty securities. */
export const coverOf = (t: { asset: string; currency: string }, o: { side: 'buy' | 'sell'; qty: number; limit: number }) =>
  o.side === 'buy' ? { currency: t.currency, cap: o.qty * o.limit } : { currency: t.asset, cap: o.qty };
/** Penalty for a failed settlement — from the cover: margin_bp of it, at least one unit. */
export const penaltyOf = (t: { margin_bp: number }, cap: number) => Math.min(cap, Math.max(1, Math.ceil(cap * t.margin_bp / 10_000)));

/**
 * Order plan (payer — investor). Terms from the lock: reveal_ms falls on the close + reveal window, by P =
 * reveal_ms + 3 · settle_ms the venue marks the settlement outcome. The cover (payout 0):
 * - after "filled" the investor moves it into the settlement deals named in the mark (move);
 * - to the venue — the penalty from "defaulted" (a hidden amount), by P, without a dispute; or by the arbiter's ruling; the rest — back;
 * - back in full: "unfilled"; "settled"; not revealed by the reveal deadline; no "filled" by P; no "defaulted" by P.
 */
export function orderPlan(o: { reveal_ms: number; settle_ms: number }): PlanPublic {
  const revealed: Cond = { fact: 'reveal', by: 'investor' }, filled: Cond = { fact: 'filled', by: 'venue' }, unfilled: Cond = { fact: 'unfilled', by: 'venue' };
  const settled: Cond = { fact: 'settled', by: 'venue' }, defaulted: Cond = { fact: 'defaulted', by: 'venue' };
  const disputed: Cond = { any: [{ fact: 'disputed', by: 'investor' }, { fact: 'disputed', by: 'venue' }] };
  const ruling: Cond = { fact: 'ruling', by: 'arbiter' };
  const R: Cond = { deadline: { ms: o.reveal_ms } }, P: Cond = { deadline: { ms: o.reveal_ms + 3 * o.settle_ms } };
  const keep: Cond = { all: [defaulted, P, { not: settled }, { not: disputed }] };
  const back: Cond = { any: [{ all: [unfilled, { not: disputed }] }, { all: [settled, { not: disputed }] }, { all: [R, { not: revealed }, { not: disputed }] },
    { all: [P, { not: filled }, { not: disputed }] }, { all: [P, { not: defaulted }, { not: disputed }] }] };
  return {
    payer: 'investor',
    payouts: [
      { to: 'venue', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'deposit' }, { fact: 'defaulted', by: 'venue', field: 'penalty' }], release: { any: [keep, ruling] }, cancel: back,
        move: { fact: 'filled', by: 'venue' } },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { all: [{ not: disputed }, { any: [keep, back] }] } },
    ],
    refund_all: { fact: 'refund', by: 'venue' },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as unknown as PlanPublic;
}

/** Settlement deal of a fill: each side derives its id from the result. */
export const settleId = (market: string, f: Fill) => hashId({ settle: market, buy: f.buy, sell: f.sell } as unknown as Json);
/** Salt of the hidden condition of the seller's deposit: from the salt of their order (known to the result's participants but not to the network). */
export const settleSalt = (market: string, f: Fill, sellerSalt: string) => hex(bindField(`stocks-settle:${market}:${f.buy}:${f.sell}:${sellerSalt}`));
/** Hidden condition: the seller deposited at least qty securities asset. */
export const settleCommit = (qty: number, asset: string, salt: string) => hex(condCommitment(BigInt(qty), assetField(asset), BigInt(salt)));

/** Settlement plan: both payouts depend on the seller's deposit that meets the hidden condition; not there in time — everything back. */
export function settlePlan(p: { settle_ms: number; commit: string }): PlanPublic {
  const done: Cond = { deposited: { by: 'seller', min: 1, commit: p.commit } };
  return { payer: 'buyer',
    payouts: [{ to: 'seller', release: done }, { to: 'buyer', from_deposit: 'seller', release: done }],
    refund_all: { all: [{ deadline: { ms: p.settle_ms } }, { not: done }] } };
}

/**
 * The "filled" mark in the order deal: the result and for each fill — the settlement deal, the counterparty (where to pay and whose
 * key), the quantity, the key of the venue as observer in the settlement.
 */
export interface Leg { settle: string; side: 'buy' | 'sell'; qty: number; counter: SettleTo; me: SettleTo; watch: Did }
/** Where to move the cover: the settlement deal and the hash of its plan and keys (the network checks it at the move, ADR 0094). */
export interface Move { escrow: string; terms: string }
export interface FilledData { result: CallResult; legs: Leg[]; moves: Move[] }

/** Settlement deals of the order's fills and the hashes of their plans — both the venue and each side calculate them this way. */
export function movesOf(t: { market: string; asset: string; settle_ms: number }, r: CallResult, legs: Leg[]): Move[] {
  return legs.map(l => {
    const f = r.fills.find(x => settleId(t.market, x) === l.settle)!;
    const sellerSalt = r.orders.find(x => x.deal === f.sell)!.salt!;
    const plan = settlePlan({ settle_ms: t.settle_ms, commit: settleCommit(l.qty, t.asset, settleSalt(t.market, f, sellerSalt)) });
    const keys = l.side === 'buy' ? { buyer: l.me.key, seller: l.counter.key, venue: l.watch } : { buyer: l.counter.key, seller: l.me.key, venue: l.watch };
    return { escrow: l.settle, terms: hashId({ plan, keys } as unknown as Json) };
  });
}
export const settleKeys = (l: Leg) => l.side === 'buy' ? { buyer: l.me.key, seller: l.counter.key, venue: l.watch } : { buyer: l.counter.key, seller: l.me.key, venue: l.watch };

export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/**
 * For the arbiter: whether the investor honoured their fills — by the network's closure certificates for the settlement deals (signed
 * by validators). Empty — everything is honoured; otherwise — what is missing.
 */
export function settleFindings(o: { legs: Leg[]; certs: unknown[]; trusted: TrustedChain[] }): string[] {
  const out: string[] = [];
  for (const l of o.legs) {
    const v = o.certs.map(c => verifyClosureCert(c, o.trusted)).find(x => x.ok && x.closure.agreement === l.settle);
    if (!v || !v.ok) { out.push(`no network closure certificate for settlement ${l.settle}`); continue; }
    const c = v.closure;
    if (c.keys[l.side === 'buy' ? 'buyer' : 'seller'] !== l.me.key || c.keys[l.side === 'buy' ? 'seller' : 'buyer'] !== l.counter.key) out.push(`settlement ${l.settle}: the parties' keys are not from the venue's mark`);
    else if (c.refunded) out.push(`settlement ${l.settle} closed with a refund`);
  }
  return out;
}

/** The fills in the venue's mark are exactly ours by the result, the settlement deals are derived from the result. */
export function legErrors(market: string, r: CallResult, me: string, legs: Leg[], fills: Fill[]): string[] {
  if (legs.length !== fills.length) return ['the fills in the mark do not match the result'];
  for (const [i, f] of fills.entries()) {
    const l = legs[i]!;
    if (l.settle !== settleId(market, f) || l.qty !== f.qty || l.side !== (f.buy === me ? 'buy' : 'sell')) return ['a fill in the mark does not follow the result'];
  }
  return r.price === null && legs.length ? ['fills without a price'] : [];
}

/**
 * For the arbiter: a dispute over the period's result. The investor's evidence is the signed result from the mark, their order with the salt
 * (the digest must match the digest in the deal terms) and the fills from the mark. Empty — the venue is right.
 */
export function orderFindings(o: { venue: Did; market: string; deal: string; commit: string; evidence: { result: unknown; order: CallOrder; salt: string; legs: Leg[] } }): string[] {
  const ev = o.evidence;
  if (orderCommit({ market: o.market, ...ev.order, salt: ev.salt }) !== o.commit) return ['the investor\'s order does not match the digest in the deal — the evidence is not valid'];
  const v = verifyCallResult(ev.result, { organizer: o.venue, market: o.market, mine: { deal: o.deal, commit: o.commit, order: ev.order } });
  if (!v.ok) return v.errors;
  return legErrors(o.market, v.result, o.deal, ev.legs, v.mine?.fills ?? []);
}
