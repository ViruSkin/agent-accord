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

/** Тариф арбитра: процент от суммы сделки (в сотых долях процента, 200 = 2%), не меньше min и не больше max. */
export interface ArbiterTariff { bp: number; min: number; max: number; currency: string }
/** Потолок платы арбитру, который принимает сторона: не больше bp от суммы сделки и не больше max. */
export interface ArbiterFeeCap { bp: number; max: number }

export const tariffFee = (t: ArbiterTariff, total: number): number => Math.min(t.max, Math.max(t.min, Math.round(total * t.bp / 10_000)));
export const withinCap = (fee: number, total: number, cap: ArbiterFeeCap): boolean => fee <= cap.max && fee * 10_000 <= total * cap.bp;
