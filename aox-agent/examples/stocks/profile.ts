// Профиль stocks/v0 (aox-protocol/spec/domains/stocks, ADR 0093): купля-продажа ценных бумаг сведением заявок по
// расписанию (call-auction/v0, ADR 0092). Заявка — сделка инвестора с площадкой и арбитром: в условиях только отпечаток,
// задаток — гарантия расчёта. После итога каждое исполнение рассчитывается своей сделкой «бумаги против денег»: покупатель
// блокирует деньги продавцу, продавец вносит бумаги залогом со скрытым условием (ADR 0087); обе выплаты — разом.
// Одинаков у обеих сторон: копии в aox-node/examples/stocks и aox-agent/examples/stocks.
import { canonicalBytes, toB64u, hashId, verifyClosureCert, type Did, type Json, type Cond, type Fill, type CallResult, type TrustedChain } from 'aox-core';
import { condCommitment, assetField, bindField, hex, type PlanPublic, type ShieldedAddress } from '../../../aox-chain/src/index.ts';

export const PROFILE = 'stocks/v0';
/** Утверждение реестра в паспорте площадки: лицензия организатора торгов. */
export const VENUE_CLAIM = 'venue_license';
/** Номера выплат заявки: 0 — задаток площадке, 1 — плата арбитру. */
export const ORDER_PAYOUT = { venue: 0, arbiter: 1 } as const;
/** Номера выплат расчёта: 0 — деньги продавцу (строка покупателя), 1 — бумаги покупателю (залог продавца). */
export const SETTLE_PAYOUT = { seller: 0, buyer: 1 } as const;

/**
 * Котировка площадки на период: что торгуется (ISIN) и в какой валюте, закрытие приёма, окно раскрытия, срок расчёта,
 * задаток (не меньше margin_bp от предела заявки и не меньше min_deposit), арбитры, ключ сделки и адрес.
 */
export interface PeriodTerms {
  market: string; asset: string; currency: string; closes_at: string;
  reveal_window_ms: number; settle_ms: number;
  margin_bp: number; min_deposit: number;
  arbiters: Did[]; deal_key: Did; pay_to: ShieldedAddress; credential: Json;
}
/** Куда рассчитываться с инвестором: ключ его роли в сделке расчёта и адрес. */
export interface SettleTo { key: Did; pay_to: ShieldedAddress }

/** Задаток заявки: не меньше margin_bp от qty × limit и не меньше min_deposit. */
export const depositNeeded = (t: { margin_bp: number; min_deposit: number }, o: { qty: number; limit: number }) =>
  Math.max(t.min_deposit, Math.ceil(o.qty * o.limit * t.margin_bp / 10_000));

/**
 * План заявки (payer — investor). Сроки — от блокировки: reveal_ms приходится на закрытие + окно раскрытия, к P =
 * reveal_ms + 3 · settle_ms площадка отмечает исход расчёта. Задаток:
 * - площадке (и от неё — пострадавшей стороне): исполнена, к P нет «settled»; или решение арбитра;
 * - назад: «unfilled»; «settled»; к сроку раскрытия не раскрыта; к P нет «filled».
 */
export function orderPlan(o: { reveal_ms: number; settle_ms: number }): PlanPublic {
  const revealed: Cond = { fact: 'reveal', by: 'investor' }, filled: Cond = { fact: 'filled', by: 'venue' }, unfilled: Cond = { fact: 'unfilled', by: 'venue' };
  const settled: Cond = { fact: 'settled', by: 'venue' };
  const disputed: Cond = { any: [{ fact: 'disputed', by: 'investor' }, { fact: 'disputed', by: 'venue' }] };
  const ruling: Cond = { fact: 'ruling', by: 'arbiter' };
  const R: Cond = { deadline: { ms: o.reveal_ms } }, P: Cond = { deadline: { ms: o.reveal_ms + 3 * o.settle_ms } };
  const keep: Cond = { all: [filled, P, { not: settled }, { not: disputed }] };
  const back: Cond = { any: [{ all: [unfilled, { not: disputed }] }, { all: [settled, { not: disputed }] }, { all: [R, { not: revealed }, { not: disputed }] },
    { all: [P, { not: filled }, { not: disputed }] }] };
  return {
    payer: 'investor',
    payouts: [
      { to: 'venue', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'deposit' }], release: { any: [keep, ruling] }, cancel: back },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { all: [{ not: disputed }, { any: [keep, back] }] } },
    ],
    refund_all: { fact: 'refund', by: 'venue' },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as unknown as PlanPublic;
}

/** Сделка расчёта исполнения: её id выводит из итога каждая сторона сама. */
export const settleId = (market: string, f: Fill) => hashId({ settle: market, buy: f.buy, sell: f.sell } as unknown as Json);
/** Соль скрытого условия залога продавца: из соли его заявки (её знают участники итога, но не сеть). */
export const settleSalt = (market: string, f: Fill, sellerSalt: string) => hex(bindField(`stocks-settle:${market}:${f.buy}:${f.sell}:${sellerSalt}`));
/** Скрытое условие: продавец внёс не меньше qty бумаг asset. */
export const settleCommit = (qty: number, asset: string, salt: string) => hex(condCommitment(BigInt(qty), assetField(asset), BigInt(salt)));

/** План расчёта: обе выплаты — по залогу продавца, отвечающему скрытому условию; нет его к сроку — всё назад. */
export function settlePlan(p: { settle_ms: number; commit: string }): PlanPublic {
  const done: Cond = { deposited: { by: 'seller', min: 1, commit: p.commit } };
  return { payer: 'buyer',
    payouts: [{ to: 'seller', release: done }, { to: 'buyer', from_deposit: 'seller', release: done }],
    refund_all: { all: [{ deadline: { ms: p.settle_ms } }, { not: done }] } };
}

/**
 * Отметка «исполнена» в сделке заявки: итог и для каждого исполнения — сделка расчёта, контрагент (куда платить и чей
 * ключ), количество, ключ площадки-наблюдателя в расчёте.
 */
export interface Leg { settle: string; side: 'buy' | 'sell'; qty: number; counter: SettleTo; me: SettleTo; watch: Did }
export interface FilledData { result: CallResult; legs: Leg[] }

export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/**
 * Для арбитра: исполнил ли инвестор свои исполнения — по справкам сети о закрытии сделок расчёта (подписаны
 * валидаторами). Пусто — всё исполнено; иначе — чего не хватает.
 */
export function settleFindings(o: { legs: Leg[]; certs: unknown[]; trusted: TrustedChain[] }): string[] {
  const out: string[] = [];
  for (const l of o.legs) {
    const v = o.certs.map(c => verifyClosureCert(c, o.trusted)).find(x => x.ok && x.closure.agreement === l.settle);
    if (!v || !v.ok) { out.push(`по расчёту ${l.settle} нет справки сети о закрытии`); continue; }
    const c = v.closure;
    if (c.keys[l.side === 'buy' ? 'buyer' : 'seller'] !== l.me.key || c.keys[l.side === 'buy' ? 'seller' : 'buyer'] !== l.counter.key) out.push(`расчёт ${l.settle}: ключи сторон — не из отметки площадки`);
    else if (c.refunded) out.push(`расчёт ${l.settle} закрыт возвратом`);
  }
  return out;
}
