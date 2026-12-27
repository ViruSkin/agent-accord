// Профиль storage/v0: договор хранения файла (spec 13 §Договор хранения, ADR 0058). Роли: owner (платит), storage,
// arbiter. Сроки доказательств — этапы (spec 05 §Этапы): за каждый срок — своя выплата хранилищу. Хранилище само
// доказывает хранение к сроку (spec 13 §Доказательство хранения) и сообщает фактом held_k с хешем доказательства;
// выплата — когда владелец принял (accepted_k) или прошёл срок проверки без спора. Не доказало к сроку и окну —
// выплата отменена, деньги владельцу. Залог хранилища — владельцу по решению арбитра.
import { hashId, toB64u, canonicalBytes, type Did, type Json, type PossessionProof } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const STORAGE_PROFILE = 'storage/v0';
/** Плательщик блокирует до 4 строк одной операцией: до 4 сроков. */
export const MAX_CHECKS = 4;
export interface Money { amount: number; currency: string }
/** Сроки — от блокировки оплаты, мс; окно — сколько после срока ждать доказательства; проверка — молчание владельца. */
export interface StorageTimes { checks_ms: number[]; window_ms: number; review_ms: number }
export interface StorageQuoteTerms extends StorageTimes { blob: string; size: number; price_per_check: Money; stake: Money; arbiters: Did[]; arbiter_fee_max: number; deal_key: Did; pay_to: ShieldedAddress }
export const ev = (e: 'held' | 'accepted' | 'stage', k: number) => `${e}_${k + 1}`;
export const proofHash = (p: PossessionProof) => hashId(p as unknown as Json);
/** Номера выплат: сроки 0..n-1 — хранилищу; n — залог хранилища владельцу; n+1 — арбитру. */
export const PAYOUT = (n: number) => ({ stake: n, arbiter: n + 1 });

export function storagePlan(t: StorageTimes): PlanPublic {
  const n = t.checks_ms.length;
  if (n < 1 || n > MAX_CHECKS) throw new Error(`сроков от 1 до ${MAX_CHECKS}`);
  const disputed = { fact: 'disputed', by: 'owner' };
  const held = (k: number) => ({ fact: ev('held', k), by: 'storage' });
  const accepted = (k: number) => ({ any: [{ fact: ev('accepted', k), by: 'owner' }, { all: [{ after: { fact: ev('held', k), by: 'storage', ms: t.review_ms } }, { not: disputed }] }] });
  // срок проверки — тоже дедлайн плана: сеть делает блок ровно к сроку, он и есть маяк срока (spec 12 §Маяк)
  const missed = (k: number) => ({ all: [{ deadline: { ms: t.checks_ms[k]! } }, { deadline: { ms: t.checks_ms[k]! + t.window_ms } }, { not: held(k) }, { not: disputed }] });
  const ruling = { fact: 'ruling', by: 'arbiter' };
  const settled = { all: [{ not: disputed }, ...t.checks_ms.map((_, k) => ({ any: [accepted(k), missed(k)] }))] };
  return {
    payer: 'owner',
    payouts: [
      ...t.checks_ms.map((_, k) => ({ to: 'storage', amount_from: { fact: 'ruling', by: 'arbiter', field: ev('stage', k) }, release: { any: [accepted(k), ruling] }, cancel: missed(k) })),
      // залог хранилища — владельцу только по решению арбитра; без спора возвращается, когда все сроки решены
      { to: 'owner', from_deposit: 'storage', amount_from: { fact: 'ruling', by: 'arbiter', field: 'owner' }, release: ruling, cancel: settled },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: settled },
    ],
    refund_all: { all: t.checks_ms.map((_, k) => missed(k)) },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));
