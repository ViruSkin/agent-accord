// Профиль exchange/v0 (aox-protocol/spec/domains/exchange): обмен валют эмитентов. Одна сделка — две валюты:
// строка клиента обменнику и залог обменника строкой клиенту; обе выплаты — по подтверждению клиента и залогу.
// Одинаков у обеих сторон: копии в aox-node/examples/exchange и aox-agent/examples/exchange. ADR 0087
import { canonicalBytes, toB64u, type Did, type Json, type Cond } from 'aox-core';
import type { PlanPublic, ShieldedAddress } from '../../../aox-chain/src/index.ts';

export const PROFILE = 'exchange/v0';
/** Утверждение реестра в паспорте обменника: лицензия на обмен валют. */
export const FX_CLAIM = 'fx_license';
export interface Money { amount: number; currency: string }

/** Номера выплат: 0 — обменнику (строка клиента), 1 — клиенту (залог обменника). */
export const PAYOUT = { exchanger: 0, client: 1 } as const;
/** Наибольший срок подтверждения, который агент клиента принимает: дольше — дольше окно выбора у сторон. */
export const MAX_CONFIRM_MS = 10 * 60_000;

/** Сколько получит клиент: give × rate_e6 / 10⁶, вниз до целого (в минимальных единицах валюты обменника). */
export const getAmount = (give: number, rate_e6: number): number => Math.floor(give * rate_e6 / 1_000_000);

/**
 * План обмена: обе выплаты — по одному условию: факт клиента confirmed и залог обменника. Сумма залога в плане не
 * раскрывается (min: 1): её сверяет по открытию своей строки клиент. Нет условия к сроку — всё внесённое назад.
 */
export function exchangePlan(p: { confirm_ms: number }): PlanPublic {
  const done: Cond = { all: [{ fact: 'confirmed', by: 'client' }, { deposited: { by: 'exchanger', min: 1 } }] };
  return { payer: 'client',
    payouts: [{ to: 'exchanger', release: done }, { to: 'client', from_deposit: 'exchanger', release: done }],
    refund_all: { all: [{ deadline: { ms: p.confirm_ms } }, { not: done }] } };
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Пара обменника: что он принимает (give) и что выдаёт (get), курс и пределы суммы клиента. */
export interface Pair { give: string; get: string; rate_e6: number; min: number; max: number }

/** Котировка обменника: обе суммы, курс, срок подтверждения, паспорт с лицензией, ключ сделки и адрес. */
export interface ExchangeQuoteTerms {
  give: Money; get: Money; rate_e6: number;
  plan: { confirm_ms: number };
  /** Котировка, под которую обменник держит сумму к выдаче. */
  hold: string;
  credential: Json;
  deal_key: Did; pay_to: ShieldedAddress;
}
export interface ExchangePayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
