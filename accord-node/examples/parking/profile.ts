// Профиль parking/v0 (accord-protocol/spec/domains/parking, ADR 0109): парковка с оплатой за время. Въезд и выезд —
// встречи у ворот под отметку времени, подписанную обеими сторонами; счёт каждая сторона считает сама по тарифу из
// котировки. Заблокирован предел на весь разрешённый срок, при выезде лишнее возвращается сразу.
// Одинаков у обеих сторон: копии в accord-node/examples/parking и accord-agent/examples/parking.
import { arbiterQuoteFee, commonArbiters, pickArbiter, verifyQuote, canonicalBytes, hashId, sumsAbout, toB64u,
  type Did, type Json, type Offer, type Quote, type ArbiterFeeCap } from 'accord-core';
import type { PlanPublic, ShieldedAddress, SumOpening } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'parking/v0';
export const PAYOUT = { fee: 0, arbiter: 1 } as const;
export const MT = { mark: 'parking.mark' } as const;

/** Тариф: бесплатные минуты, цена начатого шага, предел за сутки. Едет в котировке — сменить его на стоянке нельзя. */
export interface Tariff { currency: string; free_ms: number; step_ms: number; per_step: number; day_ms: number; day_max: number }
/** Плата за время стоянки: полные сутки — по пределу, остаток — начатыми шагами, но не дороже суток. */
export function feeOf(t: Tariff, ms: number): number {
  if (ms <= t.free_ms) return 0;
  const days = Math.floor(ms / t.day_ms), rest = ms - days * t.day_ms;
  return days * t.day_max + Math.min(t.day_max, Math.ceil(rest / t.step_ms) * t.per_step);
}
/** Предел: столько блокируется на max_ms стоянки. */
export const capOf = (t: Tariff, max_ms: number) => feeOf(t, max_ms);

/** Сроки: въехать не позже (место держат), стоять не дольше, возразить на выезд без подписи водителя. */
export interface PlanParams { hold_ms: number; max_ms: number; claim_ms: number }

export function parkingPlan(p: PlanParams): PlanPublic {
  const met = (fact: string) => ({ cosigned: { fact, by: 'parking', with: 'driver', near: true } });
  const entered = met('entered'), left = met('left');
  const disputed = { any: [{ fact: 'disputed', by: 'driver' }, { fact: 'disputed', by: 'parking' }] };
  const calm = { all: [entered, left, { not: disputed }] };
  // выехал, не подтвердив (телефон сел): счёт парковки действует, если водитель промолчал срок возражения
  const silent = { all: [entered, { after: { fact: 'left', by: 'parking', ms: p.claim_ms } }, { not: disputed }] };
  // простоял дольше разрешённого — весь предел
  const overstay = { all: [entered, { deadline: { ms: p.hold_ms + p.max_ms } }, { not: { fact: 'left', by: 'parking' } }, { not: disputed }] };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  return {
    payer: 'driver',
    payouts: [
      { to: 'parking', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'fee' }, { fact: 'left', by: 'parking', field: 'fee' }], release: { any: [calm, silent, overstay, ruling] } },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { any: [calm, silent, overstay] } },
    ],
    refund_all: { all: [{ not: entered }, { not: disputed }, { any: [{ deadline: { ms: p.hold_ms } }, { fact: 'cancel', by: 'driver' }] }] },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Отметка у ворот: въезд или выезд, время; при выезде — счёт и открытие хеша, который уйдёт в сеть. */
export interface Mark { kind: 'entry' | 'exit'; lot: string; at: string; since?: string; fee?: number; sum?: SumOpening }
export const markId = (m: Mark): string => hashId(m as unknown as Json);
/** Что подтверждает водитель: отметка, при выезде — вместе с хешем суммы (ADR 0107). */
export const markHash = (m: Mark): string => m.sum ? sumsAbout(markId(m), { fee: m.sum.cm }) : markId(m);

export interface QuoteTerms {
  lot: string; tariff: Tariff; plan: PlanParams; cap: number;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true; deal_key: Did; pay_to: ShieldedAddress;
}
export interface ParkingPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }

// ---------- арбитр (обязателен) ----------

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
    if (!v.ok) throw new Error(`котировка арбитра: ${v.errors.join('; ')}`);
    fees.set(q.issuer, arbiterQuoteFee(q));
  }
  const { pool, pick } = drawArbiter({ lists: [qt.arbiters, (t.arbiter_pool ?? []) as Did[]], caps: [qt.arbiter_fee_cap, (t.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as ArbiterFeeCap], fees, seed: myQuote.id });
  if (pool.some(d => !fees.has(d))) throw new Error('нужны котировки всех общих арбитров');
  if (!pick) throw new Error('без арбитра не работаем, а подходящего общего нет');
  if (offer.roles.arbiter !== pick) throw new Error('арбитр должен быть выбран жребием среди общих');
  if (!mine.includes(pick)) throw new Error('арбитр не из нашего списка');
  return fees.get(pick)!;
}
