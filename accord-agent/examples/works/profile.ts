// Profile works/v0 (accord-protocol/spec/domains/works): works in stages — a home repairer, remote work. Payment plan by
// stages (spec 05 §Stages), stage act, permits by type of work, arbiter draw. The same for both sides: copies in
// accord-node/examples/works and accord-agent/examples/works. ADR 0036
import { type HashId, arbiterQuoteFee, hashId, withEarnest, commonArbiters, pickArbiter, verifyQuote, canonicalBytes, toB64u, blobId,
  type Did, type Json, type Offer, type Quote, type ArbiterFeeCap, type Credential, type Disclosure } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'works/v0';
/** The payer locks their payouts in one operation — up to 4 lines (spec 12 §Shielded escrow): up to 4 stages. */
export const MAX_STAGES = 4;
/**
 * Long works (ADR 0036, line move — ADR 0094): more than MAX_STAGES stages. The first deal has LONG_HEAD stages and
 * a continuation line for the sum of the rest; the rest (up to MAX_STAGES) are in the continuation deal, where the line moves
 * straight from the first one. The whole amount is locked from the start of the work.
 */
export const LONG_HEAD = MAX_STAGES - 1;
export const MAX_LONG = LONG_HEAD + MAX_STAGES;
/**
 * The warranty of long works is on the last stage, that is in the continuation: the retention travels there in the continuation line, a continuation
 * with a warranty has no more than MAX_STAGES - 1 stages. Earnest money is in the first deal, towards its first stage.
 */
export const nextMax = (warranty?: unknown) => MAX_STAGES - (warranty ? 1 : 0);
export const TRADES = ['plumbing', 'electric', 'gas', 'tiling', 'painting', 'design', 'code', 'text', 'translation'] as const;
export type Trade = typeof TRADES[number];
/** Works that need a permit: the contractor's passport must have this claim, the client's agent checks it. */
export const PERMIT: Partial<Record<Trade, string>> = { electric: 'permit_electric', gas: 'permit_gas' };

export interface Money { amount: number; currency: string }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };
/**
 * Stage: title, delivery deadline (from the payment lock, cumulative) and review term (the client's silence means accepted).
 * on_site — **on-site handover** (ADR 0076): the stage is delivered only by a meeting of the client and the contractor over the near channel under
 * the act hash; silence does not accept it.
 */
export interface Stage { title: string; due_ms: number; accept_ms: number; on_site?: true }
/** Stage act: what was done, photos and result files (hashes). The act hash is in the facts done_k and accepted_k. */
export interface Act { stage: number; title: string; summary: string; photos: string[]; files: { name: string; id: string }[]; at: string }
export const actHash = (a: Act): string => hashId(a as unknown as Json);
/** A result file matches the act: the same content digest (as for a file in storage, spec 13 — the file MAY be kept there). */
export const fileOk = (a: Act, name: string, data: Uint8Array) => a.files.some(f => f.name === name && f.id === blobId(data));

/** Fact name of stage k (from zero): done_1, accepted_1, …; the field of the arbiter's ruling — stage_1, … */
/** Warranty after delivery (ADR 0042): the retention from the last stage is held for ms after its delivery; the contractor fixes a defect
 * within fix_ms. The retention is a separate line, so with a warranty there are no more than MAX_STAGES - 1 stages. */
export interface Warranty { ms: number; fix_ms: number }

export const ev = (e: 'done' | 'accepted' | 'stage', k: number) => `${e}_${k + 1}`;

/**
 * Payment plan by stages (spec 05 §Stages). Each stage is a separate payout to the contractor: released by the client's acceptance
 * or by silence after delivery (accept_ms), if there is no dispute. An undelivered stage is cancelled if the work is stopped or this
 * or an earlier undelivered stage is overdue; stopping does not cancel a delivered stage. A dispute freezes everything not paid out,
 * the arbiter's ruling sets the amount for each stage not paid out. What is paid out is final.
 */
function worksConds(stages: Stage[]) {
  const disputed = { any: [{ fact: 'disputed', by: 'client' }, { fact: 'disputed', by: 'contractor' }] };
  const stopped = { any: [{ fact: 'stop', by: 'client' }, { fact: 'stop', by: 'contractor' }] };
  // on-site handover: done_k carries the client's meeting proof under the act hash — it is both delivery and acceptance
  const met = (k: number) => ({ cosigned: { fact: ev('done', k), by: 'contractor', with: 'client', near: true } });
  const done = (k: number) => stages[k]!.on_site ? met(k) : { fact: ev('done', k), by: 'contractor' };
  const accepted = (k: number) => stages[k]!.on_site ? met(k) : ({ any: [{ fact: ev('accepted', k), by: 'client' },
    { all: [{ after: { fact: ev('done', k), by: 'contractor', ms: stages[k]!.accept_ms } }, { not: disputed }] }] });
  const overdue = (k: number) => ({ any: stages.slice(0, k + 1).map((s, i) => ({ all: [{ deadline: { ms: s.due_ms } }, { not: done(i) }] })) });
  const dropped = (k: number) => ({ all: [{ not: done(k) }, { not: disputed }, { any: [stopped, overdue(k)] }] });
  return { disputed, stopped, done, accepted, overdue, dropped };
}
/**
 * Continuation line (long works): moves into the continuation deal after the contractor's fact `continue` (it
 * names the deal with the hash of the plan and keys). Cancelled — the work is stopped, the last stage of the first deal is not delivered in time,
 * or the client did not continue by `continueBy` (delivery deadline of the last stage plus two reviews). Payout to the contractor —
 * only by the arbiter's ruling.
 */
export const continueBy = (stages: Stage[]) => stages.at(-1)!.due_ms + 2 * stages.at(-1)!.accept_ms;
export function worksPlan(stages: Stage[], warranty?: Warranty, next?: boolean): PlanPublic {
  const max = MAX_STAGES - (warranty || next ? 1 : 0);
  if (stages.length < 1 || stages.length > max || (next && warranty)) throw new Error(`from 1 to ${max} stages`);
  const { disputed, stopped, done, accepted, dropped } = worksConds(stages);
  const ruling = { fact: 'ruling', by: 'arbiter' };
  // warranty retention: after acceptance of the last stage and the warranty term without a claim; or claimed, fixed and
  // the fix accepted (or silence after the fix). Not fixed in time — to the client. The last stage not delivered
  // and the work stopped or overdue — also to the client.
  const L = stages.length - 1;
  const defect = { fact: 'defect', by: 'client' }, fixed = { fact: 'fixed', by: 'contractor' };
  const keep = warranty ? {
    release: { any: [
      { all: [accepted(L), { after: { fact: ev('done', L), by: 'contractor', ms: warranty.ms } }, { not: defect }, { not: disputed }] },
      { all: [defect, { any: [{ fact: 'fix_accepted', by: 'client' }, { all: [{ after: { fact: 'fixed', by: 'contractor', ms: stages[L]!.accept_ms } }, { not: disputed }] }] }] },
    ] },
    cancel: { any: [dropped(L), { all: [{ after: { fact: 'defect', by: 'client', ms: warranty.fix_ms } }, { not: fixed }, { not: disputed }] }] },
  } : null;
  const contCancel = { any: [{ all: [stopped, { not: disputed }] }, dropped(L), { all: [{ deadline: { ms: continueBy(stages) } }, { not: disputed }] }] };
  const cont = next ? [{ to: 'contractor', amount_from: { fact: 'ruling', by: 'arbiter', field: 'next' }, release: ruling, cancel: contCancel, move: { fact: 'continue', by: 'contractor' } }] : [];
  const retention = keep ? [{ to: 'contractor', amount_from: { fact: 'ruling', by: 'arbiter', field: 'retention' }, release: { any: [keep.release, ruling] }, cancel: keep.cancel }] : [];
  return {
    payer: 'client',
    payouts: [
      ...stages.map((_, k) => ({ to: 'contractor', amount_from: { fact: 'ruling', by: 'arbiter', field: ev('stage', k) }, release: { any: [accepted(k), ruling] }, cancel: dropped(k) })),
      ...retention,
      ...cont,
      // the arbiter's fee comes from deposits: the contractor pays in its guarantee at once, the client — when opening a dispute; without a dispute it is cancelled
      // when each stage (and the warranty retention) is paid or cancelled
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { all: [{ not: disputed }, ...stages.map((_, k) => ({ any: [accepted(k), dropped(k)] })), ...(keep ? [{ any: [keep.release, keep.cancel] }] : []), ...(next ? [contCancel] : [])] } },
    ],
    refund_all: dropped(0),
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
/** The payout to the arbiter is the last in the stage plan (with earnest money it is followed by the earnest money and counter-earnest). */
export const arbiterPayout = (t: { stages: Stage[]; warranty?: Warranty; next?: Stage[] }) => t.stages.length + (t.next ? 1 : t.warranty ? 1 : 0);
/** Preliminary agreement (ADR 0079): earnest money towards the first stage, the rest by a deadline, the contractor's counter-earnest. */
export interface EarnestOffer { amount: number; due_ms: number; counter_ms: number }
export function earnestOk(t: { earnest?: EarnestOffer }, p: PricePart): boolean {
  const e = t.earnest;
  return !e || (Number.isSafeInteger(e.amount) && e.amount > 0 && e.amount < p.stages[0]!.amount && Number.isSafeInteger(e.due_ms) && Number.isSafeInteger(e.counter_ms) && e.counter_ms > 0 && e.counter_ms < e.due_ms);
}
/**
 * Order plan. With earnest money it is a preliminary agreement: fulfilled for the contractor — the first stage is accepted; withdrawal by its fault —
 * it stopped the work without delivering the first stage. The rest is the total without the earnest money; the first stage is paid minus the earnest money.
 */
export function contractPlan(t: { stages: Stage[]; warranty?: Warranty; earnest?: EarnestOffer; next?: Stage[] }, total: number): PlanPublic {
  // long works: the warranty is in the continuation, the first deal has none
  const base = worksPlan(t.stages, t.next ? undefined : t.warranty, !!t.next);
  if (!t.earnest) return base;
  const c = worksConds(t.stages);
  return withEarnest(base as never, { to: 'contractor', due_ms: t.earnest.due_ms, counter_ms: t.earnest.counter_ms, rest: total - t.earnest.amount, counter: t.earnest.amount,
    success: c.accepted(0) as never, fault: { all: [{ fact: 'stop', by: 'contractor' }, { not: c.done(0) }] } as never }) as unknown as PlanPublic;
}
/** Payment lines of the stages (and the retention; for long works — the continuation line with the retention): the first — minus the earnest money. */
export const stageLines = (p: PricePart, earnest?: EarnestOffer) =>
  p.next ? [...p.stages.map((m, k) => k === 0 ? m.amount - (earnest?.amount ?? 0) : m.amount), p.next.reduce((s, m) => s + m.amount, 0) + (p.retention?.amount ?? 0)]
    : [...p.stages.map((m, k) => k === 0 ? m.amount - (earnest?.amount ?? 0) : m.amount), ...(p.retention ? [p.retention.amount] : [])];
/** Continuation deal of long works: the contractor sets the id by the agreement; the hash of its plan and keys is in the fact continue. */
export const continueTerms = (payment: { plan: unknown; keys: Record<string, Did> }) => hashId({ plan: payment.plan, keys: payment.keys } as unknown as Json);
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

// ---------- contractor's quote ----------

/** Stage prices are sealed for the client and the contractor (prices). The contractor's passport — with a permit, if the work needs one. */
export interface ContractorQuoteTerms {
  trade: Trade; job: string; stages: Stage[]; prices: Json; credential: BundleT;
  /** Warranty after delivery; the retention is in prices.retention. */
  warranty?: Warranty;
  /** Preliminary agreement: earnest money, term for the rest, term for the counter-earnest (ADR 0079). */
  earnest?: EarnestOffer;
  /** By the result of the client's tender (ADR 0084): the lot; the total of the prices is the contractor's bid. */
  tender?: string;
  /** Change order to work in progress (ADR 0042): the same pair of parties and the same arbiter. */
  change_of?: HashId;
  /** Long works: stages of the continuation deal (terms count from its payment); the prices are in prices.next. */
  next?: Stage[];
  /** Estimate of the continuation deal of long works: stages and prices from the first deal, the same arbiter. */
  continues?: HashId;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true;
  deal_key: Did; pay_to: ShieldedAddress;
}
export interface PricePart { stages: Money[]; total: Money; retention?: Money; next?: Money[] }
/**
 * Tender (ADR 0084): the client's lot — what to do (about), the contractor's bid — the price of the whole work. The stage prices
 * of the estimate are scaled to the bid proportionally; the rounding remainder goes to the last stage.
 */
export interface TenderAbout { trade: Trade; job: string }
export function scaleTo(prices: Money[], total: number): Money[] {
  const sum = prices.reduce((s, m) => s + m.amount, 0);
  const out = prices.map(m => ({ ...m, amount: Math.max(1, Math.floor(m.amount * total / sum)) }));
  out[out.length - 1]!.amount += total - out.reduce((s, m) => s + m.amount, 0);
  return out;
}
export interface WorksPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }

/** The prices match: one per stage, one currency, the total is the sum (with the warranty retention, if any). */
export function pricesOk(p: PricePart, stages: Stage[], next?: Stage[]): boolean {
  if (!!p?.next !== !!next || (next && !(p.next!.length === next.length && p.next!.every(m => Number.isSafeInteger(m.amount) && m.amount > 0 && m.currency === p.total.currency)))) return false;
  if (p?.retention && !(Number.isSafeInteger(p.retention.amount) && p.retention.amount > 0 && p.retention.currency === p.total.currency)) return false;
  return Array.isArray(p?.stages) && p.stages.length === stages.length && p.stages.every(m => Number.isSafeInteger(m.amount) && m.amount > 0 && m.currency === p.total.currency)
    && p.stages.reduce((s, m) => s + m.amount, 0) + (p.retention?.amount ?? 0) + (p.next ?? []).reduce((s, m) => s + m.amount, 0) === p.total.amount;
}

// ---------- arbiter (required) ----------

export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
export function drawArbiter(input: { lists: Did[][]; caps: ArbiterFeeCap[]; fees: Map<Did, number>; seed: string }): { pool: Did[]; pick: Did | null } {
  const pool = commonArbiters(...input.lists);
  const eligible = pool.filter(d => input.fees.has(d) && input.caps.every(c => input.fees.get(d)! <= c.max));
  return { pool, pick: pickArbiter(eligible, input.seed) };
}
/** The contractor checks the arbiter: quotes of all common ones are attached, the one given by the lot is chosen (in a change order — the arbiter of the main deal). */
export function checkWorksArbiter(offer: Offer, myQuote: Quote, mine: Did[], parentArbiter?: Did): number {
  const t = offer.terms as Record<string, Json>, qt = myQuote.terms as unknown as ContractorQuoteTerms;
  const fees = new Map<Did, number>();
  for (const q of (t.arbiter_quotes ?? []) as unknown as Quote[]) {
    const v = verifyQuote(q, { to: offer.author });
    if (!v.ok) throw new Error(`arbiter quote: ${v.errors.join('; ')}`);
    if (fees.has(q.issuer)) throw new Error('two quotes from one arbiter');
    fees.set(q.issuer, arbiterQuoteFee(q));
  }
  if (parentArbiter) {
    if (offer.roles.arbiter !== parentArbiter || !fees.has(parentArbiter)) throw new Error('in a change order the arbiter is the same as in the main deal, with their quote');
    return fees.get(parentArbiter)!;
  }
  const { pool, pick } = drawArbiter({ lists: [qt.arbiters, (t.arbiter_pool ?? []) as Did[]], caps: [qt.arbiter_fee_cap, (t.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as ArbiterFeeCap], fees, seed: myQuote.id });
  if (pool.some(d => !fees.has(d))) throw new Error('quotes from all common arbiters are required');
  if (!pick) throw new Error('we do not work without an arbiter, and there is no suitable common one');
  if (offer.roles.arbiter !== pick) throw new Error('the arbiter must be drawn by lot among the common ones');
  if (!mine.includes(pick)) throw new Error('the arbiter is not on our list');
  return fees.get(pick)!;
}
