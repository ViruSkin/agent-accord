// Арбитраж: сообщения сторон арбитру. Решение арбитра — факт исполнения «ruling» (раздел 05). spec: 06
export const MT_ARBITER_DISPUTE = 'arbiter.dispute';
export const MT_ARBITER_EVIDENCE = 'arbiter.evidence';
export const MT_ARBITER_CASE = 'arbiter.case';
/** Поток: сторона следит за своим делом (заявления, доказательства, решение). */
export const MT_ARBITER_WATCH = 'arbiter.watch';
/** Событие решения арбитра: data — { <роль>: сумма, …, reason }. */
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

/** Открыть спор у арбитра: заявление стороны. */
export const openDispute = async (ch: Channel, keys: KeyPair, arbiter: Did, agreement: HashId, statement: string, data: Json = null) =>
  (await request(ch, keys, createEnvelope(keys, { to: arbiter, type: MT_ARBITER_DISPUTE, body: { agreement, statement, data } }), MT_ARBITER_CASE)).body as unknown as ArbiterCase;

/** Прислать арбитру доказательство или объяснение по делу. */
export const sendEvidence = async (ch: Channel, keys: KeyPair, arbiter: Did, agreement: HashId, text: string, data: Json = null) =>
  (await request(ch, keys, createEnvelope(keys, { to: arbiter, type: MT_ARBITER_EVIDENCE, body: { agreement, text, data } }), MT_ARBITER_CASE)).body as unknown as ArbiterCase;

import { sha256 } from '@noble/hashes/sha2.js';
import { utf8 } from './bytes.ts';
import { seal, unseal, type Sealed } from './sealed.ts';

export interface DealTotal { amount: number; currency: string }

/**
 * Тело запроса котировки у арбитра. Сумма сделки запечатана для запросившего и арбитра: котировка повторяет запрос
 * (поле request), а котировки арбитров кладутся в предложение и видны всем сторонам (spec 06 §Арбитр в соглашении).
 */
export const arbiterQuoteRequest = async (profile: string, total: DealTotal, arbiter: Did, me: Did): Promise<Json> =>
  ({ profile, total: await seal(total as unknown as Json, [me, arbiter]) }) as unknown as Json;

/** Сумма сделки из запроса котировки — только запечатанная; открытая сумма — отказ: её увидели бы все стороны. */
export async function arbiterRequestTotal(body: unknown, keys: KeyPair): Promise<DealTotal> {
  const s = (body as { total?: unknown } | null)?.total as Sealed | undefined;
  if (!s || (s as { v?: unknown }).v !== 1) throw new Error('нужна сумма сделки, запечатанная для нас: { total: Sealed }');
  const t = await unseal(s, keys) as unknown as DealTotal;
  if (!t || !Number.isSafeInteger(t.amount) || t.amount <= 0 || typeof t.currency !== 'string') throw new Error('сумма сделки: { amount, currency }');
  return t;
}

/**
 * Выбор арбитра из общего списка «жребием», который может проверить любая сторона:
 * список сортируется, индекс — первые 6 байт SHA-256(seed) по модулю длины. Seed — данные сделки
 * (например, id котировок), поэтому ни одна сторона не подберёт удобного арбитра под сделку.
 */
export function pickArbiter(pool: Did[], seed: string): Did | null {
  const uniq = [...new Set(pool)].sort();
  if (!uniq.length) return null;
  const h = sha256(utf8(seed));
  let n = 0;
  for (let i = 0; i < 6; i++) n = n * 256 + h[i]!;
  return uniq[n % uniq.length]!;
}

/** Общие арбитры: те, что есть во всех списках. */
export const commonArbiters = (...lists: Did[][]): Did[] => lists.reduce((acc, l) => acc.filter(d => l.includes(d)));

/**
 * Корзина тарифа арбитра: сделки на сумму до `upto` включительно (после верхней границы прежней корзины) платят `fee`.
 * `upto: null` — последняя корзина, без верхней границы.
 */
export interface FeeBracket { upto: number | null; fee: number }
/**
 * Тариф арбитра — корзины по сумме сделки (spec: 06 §Арбитр в соглашении, ADR 0024). Плата одна на всю корзину, поэтому
 * открытая плата выдаёт только диапазон суммы, а не её саму.
 */
export interface ArbiterTariff { currency: string; brackets: FeeBracket[] }
/** Корзина не уже этого: верхняя граница каждой следующей — не меньше чем вдвое выше прежней. */
export const MIN_BRACKET_RATIO = 2;
export const MAX_BRACKETS = 16;

/** Ошибки тарифа; пустой список — тариф годится. */
export function tariffErrors(t: ArbiterTariff): string[] {
  const e: string[] = [];
  if (!t || typeof t.currency !== 'string' || !t.currency) return ['tariff.currency: нужна валюта'];
  const b = t.brackets;
  if (!Array.isArray(b) || b.length === 0) return ['tariff.brackets: нужна хотя бы одна корзина'];
  if (b.length > MAX_BRACKETS) e.push(`tariff.brackets: не больше ${MAX_BRACKETS}`);
  let prev = 0, prevFee = 0;
  b.forEach((x, i) => {
    const last = i === b.length - 1;
    if (!Number.isSafeInteger(x.fee) || x.fee < 0) e.push(`brackets[${i}].fee: целое не меньше 0`);
    else if (x.fee < prevFee) e.push(`brackets[${i}].fee: плата не убывает с суммой`);
    else prevFee = x.fee;
    if (x.upto === null) { if (!last) e.push(`brackets[${i}].upto: null — только у последней корзины`); return; }
    if (!Number.isSafeInteger(x.upto) || x.upto <= 0) { e.push(`brackets[${i}].upto: целое больше 0`); return; }
    if (i > 0 && x.upto < prev * MIN_BRACKET_RATIO) e.push(`brackets[${i}].upto: корзина уже чем в ${MIN_BRACKET_RATIO} раза — выдаёт сумму`);
    prev = x.upto;
  });
  return e;
}

/** Корзина для суммы сделки: `{ from, upto, fee }` (from — исключительно) или null, если сумма выше последней корзины. */
export function tariffBracket(t: ArbiterTariff, total: number): { from: number; upto: number | null; fee: number } | null {
  let from = 0;
  for (const x of t.brackets) {
    if (x.upto === null || total <= x.upto) return { from, upto: x.upto, fee: x.fee };
    from = x.upto;
  }
  return null;
}

/** Плата арбитра за сделку на сумму total по его тарифу; null — сумма вне тарифа, арбитр не берётся. */
export const tariffFee = (t: ArbiterTariff, total: number): number | null => tariffBracket(t, total)?.fee ?? null;

/**
 * Плата из котировки арбитра для отсева по потолкам (spec: 06 §Арбитр в соглашении). Тариф с корзинами уже ×2, плата не из
 * его корзин или — если сторона знает сумму (total) — не по корзине этой суммы: арбитр не годится, плата Infinity,
 * и его отсеет любой потолок.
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
 * Процентный тариф (в сотых долях процента, 200 = 2%), не меньше min и не больше max. Годится там, где плата закрыта
 * и видна только сторонам, которые и так знают сумму (взнос страховщику), — не для открытой платы арбитру.
 */
export interface PercentTariff { bp: number; min: number; max: number; currency: string }
export const percentFee = (t: PercentTariff, total: number): number => Math.min(t.max, Math.max(t.min, Math.round(total * t.bp / 10_000)));
/** Потолок платы арбитру, который принимает сторона: не больше bp от суммы сделки и не больше max. */
export interface ArbiterFeeCap { bp: number; max: number }

export const withinCap = (fee: number, total: number, cap: ArbiterFeeCap): boolean => fee <= cap.max && fee * 10_000 <= total * cap.bp;
