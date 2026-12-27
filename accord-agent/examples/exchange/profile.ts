// Профиль exchange/v0 (accord-protocol/spec/domains/exchange): обмен валют эмитентов. Одна сделка — две валюты:
// строка клиента обменнику и залог обменника строкой клиенту. Обе выплаты — по залогу обменника, который доказанно
// отвечает скрытому условию плана: валюта и сумма к выдаче (сеть проверяет, но не видит). ADR 0087
// Одинаков у обеих сторон: копии в accord-node/examples/exchange и accord-agent/examples/exchange.
import { canonicalBytes, toB64u, type Did, type Json, type Cond } from 'accord-core';
import { condCommitment, assetField, hex, unhex, type PlanPublic, type ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'exchange/v0';
/** Утверждение реестра в паспорте обменника: лицензия на обмен валют. */
export const FX_CLAIM = 'fx_license';
export interface Money { amount: number; currency: string }

/** Номера выплат: 0 — обменнику (строка клиента), 1 — клиенту (залог обменника). */
export const PAYOUT = { exchanger: 0, client: 1 } as const;
/** Наибольший срок залога обменника, который агент клиента принимает: дольше — дольше деньги клиента ждут. */
export const MAX_DEPOSIT_MS = 10 * 60_000;

/** Сколько получит клиент: give × rate_e6 / 10⁶, вниз до целого (в минимальных единицах валюты обменника). */
export const getAmount = (give: number, rate_e6: number): number => Math.floor(give * rate_e6 / 1_000_000);

/** Скрытое условие залога обменника: не меньше get.amount в валюте get.currency; соль — из котировки. */
export const exchangeCommit = (get: Money, salt: string): string => hex(condCommitment(BigInt(get.amount), assetField(get.currency), unhex(salt)));

/**
 * План обмена: обе выплаты — по одному условию: залог обменника, доказанно отвечающий скрытому условию (валюта и
 * сумма к выдаче). Нет такого залога к сроку deposit_ms — всё внесённое назад. Ни валют, ни сумм в плане нет.
 */
export function exchangePlan(p: { deposit_ms: number; commit: string }): PlanPublic {
  const done: Cond = { deposited: { by: 'exchanger', min: 1, commit: p.commit } };
  return { payer: 'client',
    payouts: [{ to: 'exchanger', release: done }, { to: 'client', from_deposit: 'exchanger', release: done }],
    refund_all: { all: [{ deadline: { ms: p.deposit_ms } }, { not: done }] } };
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Пара обменника: что он принимает (give) и что выдаёт (get), курс и пределы суммы клиента. */
export interface Pair { give: string; get: string; rate_e6: number; min: number; max: number }

/** Котировка обменника: обе суммы, курс, срок залога, соль условия, паспорт с лицензией, ключ сделки и адрес. */
export interface ExchangeQuoteTerms {
  give: Money; get: Money; rate_e6: number;
  plan: { deposit_ms: number };
  /** Соль скрытого условия залога (знают только стороны). */
  salt: string;
  /** Котировка, под которую обменник держит сумму к выдаче. */
  hold: string;
  credential: Json;
  deal_key: Did; pay_to: ShieldedAddress;
}
export interface ExchangePayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
