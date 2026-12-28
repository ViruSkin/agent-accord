// Arbitration: messages from the parties to the arbiter. The arbiter's ruling is a "ruling" fulfillment fact (section
// 05). spec: 06
export const MT_ARBITER_DISPUTE = 'arbiter.dispute';
export const MT_ARBITER_EVIDENCE = 'arbiter.evidence';
export const MT_ARBITER_CASE = 'arbiter.case';
/** Stream: a party follows its case (statements, evidence, ruling). */
export const MT_ARBITER_WATCH = 'arbiter.watch';
/** Arbiter's ruling event: data — { <role>: amount, …, reason }. */
export const RULING_EVENT = 'ruling';
export const ARBITER_ROLE = 'arbiter';

import { request } from './http.ts';
import { createEnvelope, type Channel } from './envelope.ts';
import type { Did, KeyPair } from './identity.ts';
import type { HashId, Json } from './canonical.ts';

export interface ArbiterCase {
  agreement: HashId;
  status: 'open' | 'ruled';
  opened_by: Did | null;
  statement: string | null;
  opened_at: string | null;
  evidence: { from: Did; text: string; data: Json; at: string }[];
  ruling: Json | null;
}

/** Open a dispute with the arbiter: the party's statement. */
export const openDispute = async (ch: Channel, keys: KeyPair, arbiter: Did, agreement: HashId, statement: string, data: Json = null) =>
  (await request(ch, keys, createEnvelope(keys, { to: arbiter, type: MT_ARBITER_DISPUTE, body: { agreement, statement, data } }), MT_ARBITER_CASE)).body as unknown as ArbiterCase;

/** Send the arbiter evidence or an explanation in the case. */
export const sendEvidence = async (ch: Channel, keys: KeyPair, arbiter: Did, agreement: HashId, text: string, data: Json = null) =>
  (await request(ch, keys, createEnvelope(keys, { to: arbiter, type: MT_ARBITER_EVIDENCE, body: { agreement, text, data } }), MT_ARBITER_CASE)).body as unknown as ArbiterCase;

import { sha256 } from '@noble/hashes/sha2.js';
import { utf8 } from './bytes.ts';
import { seal, unseal, type Sealed } from './sealed.ts';

export interface DealTotal { amount: number; currency: string }

/**
 * Body of a quote request to the arbiter. The deal amount is sealed for the requester and the arbiter: the quote
 * repeats the request (the request field), and arbiters' quotes are put into the offer and seen by all parties (spec 06
 * §The arbiter in the agreement).
 */
export const arbiterQuoteRequest = async (profile: string, total: DealTotal, arbiter: Did, me: Did): Promise<Json> =>
  ({ profile, total: await seal(total as unknown as Json, [me, arbiter]) }) as unknown as Json;

/** Deal amount from a quote request — sealed only; an open amount is refused: all parties would see it. */
export async function arbiterRequestTotal(body: unknown, keys: KeyPair): Promise<DealTotal> {
  const s = (body as { total?: unknown } | null)?.total as Sealed | undefined;
  if (!s || (s as { v?: unknown }).v !== 1) throw new Error('the deal amount sealed for us is required: { total: Sealed }');
  const t = await unseal(s, keys) as unknown as DealTotal;
  if (!t || !Number.isSafeInteger(t.amount) || t.amount <= 0 || typeof t.currency !== 'string') throw new Error('deal amount: { amount, currency }');
  return t;
}

/**
 * Choosing an arbiter from the common list "by lot", in a way any party can verify:
 * the list is sorted, the index is the first 6 bytes of SHA-256(seed) modulo the length. The seed is deal data
 * (for example, quote ids). The lot spreads cases among arbiters; it does not protect from a party that asks for quotes again and
 * again until it likes the result. What protects is the list itself: each party puts there only arbiters it trusts (spec 06).
 */
export function pickArbiter(pool: Did[], seed: string): Did | null {
  const uniq = [...new Set(pool)].sort();
  if (!uniq.length) return null;
  const h = sha256(utf8(seed));
  let n = 0;
  for (let i = 0; i < 6; i++) n = n * 256 + h[i]!;
  return uniq[n % uniq.length]!;
}

/** Common arbiters: those present in all lists. */
export const commonArbiters = (...lists: Did[][]): Did[] => lists.reduce((acc, l) => acc.filter(d => l.includes(d)));

/**
 * Arbiter's fee bracket: deals up to `upto` inclusive (above the upper bound of the previous bracket) pay `fee`.
 * `upto: null` — the last bracket, without an upper bound.
 */
export interface FeeBracket { upto: number | null; fee: number }
/**
 * Arbiter's tariff — brackets by deal amount (spec: 06 §The arbiter in the agreement, ADR 0024). The fee is the same
 * across a bracket, so an open fee reveals only the range of the amount, not the amount itself.
 */
export interface ArbiterTariff { currency: string; brackets: FeeBracket[] }
/** A bracket is no narrower than this: the upper bound of each next one is at least twice that of the previous one. */
export const MIN_BRACKET_RATIO = 2;
export const MAX_BRACKETS = 16;

/** Tariff errors; an empty list means the tariff is valid. */
export function tariffErrors(t: ArbiterTariff): string[] {
  const e: string[] = [];
  if (!t || typeof t.currency !== 'string' || !t.currency) return ['tariff.currency: a currency is required'];
  const b = t.brackets;
  if (!Array.isArray(b) || b.length === 0) return ['tariff.brackets: at least one bracket is required'];
  if (b.length > MAX_BRACKETS) e.push(`tariff.brackets: at most ${MAX_BRACKETS}`);
  let prev = 0, prevFee = 0;
  b.forEach((x, i) => {
    const last = i === b.length - 1;
    if (!Number.isSafeInteger(x.fee) || x.fee < 0) e.push(`brackets[${i}].fee: an integer not less than 0`);
    else if (x.fee < prevFee) e.push(`brackets[${i}].fee: the fee must not decrease as the amount grows`);
    else prevFee = x.fee;
    if (x.upto === null) { if (!last) e.push(`brackets[${i}].upto: null is only for the last bracket`); return; }
    if (!Number.isSafeInteger(x.upto) || x.upto <= 0) { e.push(`brackets[${i}].upto: an integer greater than 0`); return; }
    if (i > 0 && x.upto < prev * MIN_BRACKET_RATIO) e.push(`brackets[${i}].upto: the bracket ratio is below ${MIN_BRACKET_RATIO} — it reveals the amount`);
    prev = x.upto;
  });
  return e;
}

/** Bracket for a deal amount: `{ from, upto, fee }` (from is exclusive), or null if the amount is above the last bracket. */
export function tariffBracket(t: ArbiterTariff, total: number): { from: number; upto: number | null; fee: number } | null {
  let from = 0;
  for (const x of t.brackets) {
    if (x.upto === null || total <= x.upto) return { from, upto: x.upto, fee: x.fee };
    from = x.upto;
  }
  return null;
}

/** Arbiter's fee for a deal of amount total by its tariff; null — the amount is outside the tariff, the arbiter does not take it. */
export const tariffFee = (t: ArbiterTariff, total: number): number | null => tariffBracket(t, total)?.fee ?? null;

/**
 * Fee from the arbiter's quote, for filtering by caps (spec: 06 §The arbiter in the agreement). A tariff with brackets
 * narrower than ×2, a fee not from its brackets or — if the party knows the amount (total) — not from the bracket of
 * that amount: the arbiter is unsuitable, the fee is Infinity, and any cap filters it out.
 */
export function arbiterQuoteFee(q: { terms: unknown }, total?: number): number {
  const t = q.terms as { fee?: { amount?: unknown; currency?: unknown }; tariff?: ArbiterTariff } | null;
  const fee = t?.fee?.amount;
  if (!t?.tariff || typeof fee !== 'number' || !Number.isSafeInteger(fee) || tariffErrors(t.tariff).length) return Infinity;
  if (t.fee!.currency !== t.tariff.currency || !t.tariff.brackets.some(b => b.fee === fee)) return Infinity;
  if (total !== undefined && tariffFee(t.tariff, total) !== fee) return Infinity;
  return fee;
}

/**
 * Percentage tariff (in hundredths of a percent, 200 = 2%), not less than min and not more than max. Suitable where the
 * fee is private and visible only to parties who know the amount anyway (an insurer's premium), not for an open arbiter
 * fee.
 */
export interface PercentTariff { bp: number; min: number; max: number; currency: string }
export const percentFee = (t: PercentTariff, total: number): number => Math.min(t.max, Math.max(t.min, Number((BigInt(total) * BigInt(t.bp) + 5_000n) / 10_000n)));
/** Cap on the arbiter fee a party accepts: at most bp of the deal amount and at most max. */
export interface ArbiterFeeCap { bp: number; max: number }

export const withinCap = (fee: number, total: number, cap: ArbiterFeeCap): boolean => fee <= cap.max && BigInt(fee) * 10_000n <= BigInt(total) * BigInt(cap.bp);
