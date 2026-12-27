// Профиль search-pass/v0: оплата подписки на поиск у индексатора через эскроу сети (spec 03 §Подписка на поиск,
// ADR 0055). Роли: subscriber (платит), indexer. Выплата индексатору — по его факту «пропуск выдан»; не выдал к сроку —
// всё назад. Не часть фреймворка: индексатор вправе принимать оплату по-своему.
import type { Did, Json, SearchPlan } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PASS_PROFILE = 'search-pass/v0';
export const PASS_ISSUE_MS = 10 * 60_000;
export function passPlan(): PlanPublic {
  const issued = { fact: 'issued', by: 'indexer' };
  return { payer: 'subscriber', payouts: [{ to: 'indexer', release: issued }], refund_all: { all: [{ deadline: { ms: PASS_ISSUE_MS } }, { not: issued }] } } as PlanPublic;
}
/** Котировка индексатора: тариф целиком, на какой ключ будет пропуск, ключ сделки и адрес оплаты. */
export interface PassQuoteTerms { plan: SearchPlan; holder: Did; after: string | null; deal_key: Did; pay_to: ShieldedAddress }
export interface PassPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b as Json);
