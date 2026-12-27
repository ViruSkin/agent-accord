// Профиль stocks/v0 (accord-protocol/spec/domains/stocks, ADR 0093): купля-продажа ценных бумаг сведением заявок по
// расписанию (call-auction/v0, ADR 0092). Заявка — сделка инвестора с площадкой и арбитром: в условиях только отпечаток,
// покрытие заявки (покупатель — деньги по пределу, продавец — бумаги) заблокировано с подачи. После итога покрытие
// переносится (ADR 0094) прямо в сделку расчёта каждого исполнения «бумаги против денег»: покупатель — деньги продавцу,
// продавец — бумаги залогом со скрытым условием (ADR 0087); обе выплаты — разом. Не перенёс — штраф из покрытия.
// Одинаков у обеих сторон: копии в accord-node/examples/stocks и accord-agent/examples/stocks.
import { canonicalBytes, toB64u, hashId, verifyClosureCert, verifyCallResult, orderCommit, type Did, type Json, type Cond, type Fill, type CallResult, type CallOrder, type TrustedChain } from 'accord-core';
import { condCommitment, assetField, bindField, hex, type PlanPublic, type ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'stocks/v0';
/** Утверждение реестра в паспорте площадки: лицензия организатора торгов. */
export const VENUE_CLAIM = 'venue_license';
/** Номера выплат заявки: 0 — покрытие (штраф площадке, перенос в расчёт), 1 — плата арбитру. */
export const ORDER_PAYOUT = { venue: 0, arbiter: 1 } as const;
/** Номера выплат расчёта: 0 — деньги продавцу (строка покупателя), 1 — бумаги покупателю (залог продавца). */
export const SETTLE_PAYOUT = { seller: 0, buyer: 1 } as const;

/**
 * Котировка площадки на период: что торгуется (ISIN) и в какой валюте, закрытие приёма, окно раскрытия, срок расчёта,
 * штраф за срыв расчёта (margin_bp от покрытия, не меньше единицы), арбитры, ключ сделки и адрес.
 */
export interface PeriodTerms {
  market: string; asset: string; currency: string; closes_at: string;
  reveal_window_ms: number; settle_ms: number;
  margin_bp: number;
  arbiters: Did[]; deal_key: Did; pay_to: ShieldedAddress; credential: Json;
}
/** Куда рассчитываться с инвестором: ключ его роли в сделке расчёта и адрес. */
export interface SettleTo { key: Did; pay_to: ShieldedAddress }

/** Покрытие заявки: покупатель — qty × limit в валюте периода, продавец — qty бумаг. */
export const coverOf = (t: { asset: string; currency: string }, o: { side: 'buy' | 'sell'; qty: number; limit: number }) =>
  o.side === 'buy' ? { currency: t.currency, cap: o.qty * o.limit } : { currency: t.asset, cap: o.qty };
/** Штраф за срыв расчёта — из покрытия: margin_bp от него, не меньше единицы. */
export const penaltyOf = (t: { margin_bp: number }, cap: number) => Math.min(cap, Math.max(1, Math.ceil(cap * t.margin_bp / 10_000)));

/**
 * План заявки (payer — investor). Сроки — от блокировки: reveal_ms приходится на закрытие + окно раскрытия, к P =
 * reveal_ms + 3 · settle_ms площадка отмечает исход расчёта. Покрытие (выплата 0):
 * - после «filled» инвестор переносит его в сделки расчёта, названные в отметке (move);
 * - площадке — штраф из «defaulted» (скрытая сумма), к P, без спора; или по решению арбитра; остаток — назад;
 * - назад целиком: «unfilled»; «settled»; к сроку раскрытия не раскрыта; к P нет «filled»; к P нет «defaulted».
 */
export function orderPlan(o: { reveal_ms: number; settle_ms: number }): PlanPublic {
  const revealed: Cond = { fact: 'reveal', by: 'investor' }, filled: Cond = { fact: 'filled', by: 'venue' }, unfilled: Cond = { fact: 'unfilled', by: 'venue' };
  const settled: Cond = { fact: 'settled', by: 'venue' }, defaulted: Cond = { fact: 'defaulted', by: 'venue' };
  const disputed: Cond = { any: [{ fact: 'disputed', by: 'investor' }, { fact: 'disputed', by: 'venue' }] };
  const ruling: Cond = { fact: 'ruling', by: 'arbiter' };
  const R: Cond = { deadline: { ms: o.reveal_ms } }, P: Cond = { deadline: { ms: o.reveal_ms + 3 * o.settle_ms } };
  const keep: Cond = { all: [defaulted, P, { not: settled }, { not: disputed }] };
  const back: Cond = { any: [{ all: [unfilled, { not: disputed }] }, { all: [settled, { not: disputed }] }, { all: [R, { not: revealed }, { not: disputed }] },
    { all: [P, { not: filled }, { not: disputed }] }, { all: [P, { not: defaulted }, { not: disputed }] }] };
  return {
    payer: 'investor',
    payouts: [
      { to: 'venue', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'deposit' }, { fact: 'defaulted', by: 'venue', field: 'penalty' }], release: { any: [keep, ruling] }, cancel: back,
        move: { fact: 'filled', by: 'venue' } },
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
/** Куда переносить покрытие: сделка расчёта и хеш её плана и ключей (сеть сверяет при переносе, ADR 0094). */
export interface Move { escrow: string; terms: string }
export interface FilledData { result: CallResult; legs: Leg[]; moves: Move[] }

/** Сделки расчёта исполнений заявки и хеши их планов — так их считает и площадка, и каждая сторона. */
export function movesOf(t: { market: string; asset: string; settle_ms: number }, r: CallResult, legs: Leg[]): Move[] {
  return legs.map(l => {
    const f = r.fills.find(x => settleId(t.market, x) === l.settle)!;
    const sellerSalt = r.orders.find(x => x.deal === f.sell)!.salt!;
    const plan = settlePlan({ settle_ms: t.settle_ms, commit: settleCommit(l.qty, t.asset, settleSalt(t.market, f, sellerSalt)) });
    const keys = l.side === 'buy' ? { buyer: l.me.key, seller: l.counter.key, venue: l.watch } : { buyer: l.counter.key, seller: l.me.key, venue: l.watch };
    return { escrow: l.settle, terms: hashId({ plan, keys } as unknown as Json) };
  });
}
export const settleKeys = (l: Leg) => l.side === 'buy' ? { buyer: l.me.key, seller: l.counter.key, venue: l.watch } : { buyer: l.counter.key, seller: l.me.key, venue: l.watch };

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

/** Исполнения в отметке площадки — ровно наши по итогу, сделки расчёта выведены из итога. */
export function legErrors(market: string, r: CallResult, me: string, legs: Leg[], fills: Fill[]): string[] {
  if (legs.length !== fills.length) return ['исполнения в отметке не совпадают с итогом'];
  for (const [i, f] of fills.entries()) {
    const l = legs[i]!;
    if (l.settle !== settleId(market, f) || l.qty !== f.qty || l.side !== (f.buy === me ? 'buy' : 'sell')) return ['исполнение в отметке — не по итогу'];
  }
  return r.price === null && legs.length ? ['исполнения без цены'] : [];
}

/**
 * Для арбитра: спор по итогу периода. Доказательства инвестора — подписанный итог из отметки, его заявка с солью
 * (отпечаток должен сойтись с отпечатком в условиях сделки) и исполнения из отметки. Пусто — площадка права.
 */
export function orderFindings(o: { venue: Did; market: string; deal: string; commit: string; evidence: { result: unknown; order: CallOrder; salt: string; legs: Leg[] } }): string[] {
  const ev = o.evidence;
  if (orderCommit({ market: o.market, ...ev.order, salt: ev.salt }) !== o.commit) return ['заявка инвестора не сходится с отпечатком в сделке — доказательство не годится'];
  const v = verifyCallResult(ev.result, { organizer: o.venue, market: o.market, mine: { deal: o.deal, commit: o.commit, order: ev.order } });
  if (!v.ok) return v.errors;
  return legErrors(o.market, v.result, o.deal, ev.legs, v.mine?.fills ?? []);
}
