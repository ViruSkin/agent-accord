// Профиль tours/v0 (aox-protocol/spec/domains/tours): групповые экскурсии и туры с порогом участников. Каждый
// турист — своя сделка с гидом; все сделки ссылаются на группу сети: в момент решения сеть считает допущенные гидом
// оплаты — набралось не меньше min, и деньги гиду по явке встречей; не набралось — всем всё назад само. ADR 0088
// Одинаков у обеих сторон: копии в aox-node/examples/tours и aox-agent/examples/tours.
import { canonicalBytes, toB64u, type Did, type Json, type Cond } from 'aox-core';
import type { PlanPublic, ShieldedAddress } from '../../../aox-chain/src/index.ts';

export const PROFILE = 'tours/v0';
export interface Money { amount: number; currency: string }

/**
 * Тур: время по часам сети (мс от эпохи). decide_at — момент решения «набралась ли группа», до начала. no_show — часть
 * цены, которую гид оставляет себе, если группа набралась, а турист не пришёл (0 — неустойки нет). requires — утверждения
 * паспорта, которые турист раскрывает гиду (например, age_over_18), каждое ДОЛЖНО быть true; gear — что взять с собой:
 * турист подтверждает список при записи. rent — что из списка гид даёт напрокат: цена (в валюте тура) и сколько штук
 * на группу. Прокат входит в первую строку оплаты: гиду по явке, иначе назад вместе с ценой.
 */
export interface Trip { code: string; title: string; place: string; starts_at: number; ends_at: number; decide_at: number; price: Money; no_show: number; min: number; max: number;
  requires: string[]; gear: string[]; rent: RentItem[] }
export interface RentItem { item: string; price: number; stock: number }

/**
 * План туриста: оплата гиду — когда группа набралась и турист пришёл (встреча по ближнему каналу). Всё назад —
 * группа не набралась (или сделку не допустили), гид отменил до встречи, турист отказался до решения.
 * Неустойка (no_show) — вторая строка: гиду, если группа набралась и турист пришёл или тур кончился; первая строка
 * (цена без неустойки) к концу тура без встречи отменяется — назад туристу. Без неустойки к концу тура без встречи
 * назад всё. Поздний отказ туриста (после решения, до встречи) — как неявка, но сразу: неустойка гиду, остальное назад;
 * без неустойки — назад всё. Гид не взял туриста на месте (turned_away: нет своего снаряжения из списка) — так же, только
 * если группа набралась и встречи не было. Строки: [price − no_show, no_show].
 */
export function tourPlan(p: { group: string; end_at: number; no_show: boolean }): PlanPublic {
  const reached: Cond = { group: { id: p.group, outcome: 'reached' } }, failed: Cond = { group: { id: p.group, outcome: 'failed' } };
  const met: Cond = { cosigned: { fact: 'checked_in', by: 'guide', with: 'tourist', near: true } };
  const end: Cond = { time: { at: p.end_at } }, quit: Cond = { fact: 'cancel', by: 'tourist' };
  const off: Cond = { any: [quit, { all: [{ fact: 'turned_away', by: 'guide' }, reached] }] };
  const early: Cond[] = [failed,
    { all: [{ fact: 'cancelled', by: 'guide' }, { not: met }] },
    { all: [quit, { not: reached }, { not: failed }] }];
  if (!p.no_show) return { payer: 'tourist', payouts: [{ to: 'guide', release: { all: [reached, met] } }], refund_all: { any: [...early, { all: [{ any: [end, off] }, { not: met }] }] } };
  return { payer: 'tourist',
    payouts: [{ to: 'guide', release: { all: [reached, met] }, cancel: { all: [{ any: [end, off] }, { not: met }] } },
      { to: 'guide', release: { all: [reached, { any: [met, end, off] }] } }],
    refund_all: { any: early } };
}
/** Сумма проката выбранных вещей; null — вещи нет в прокате или она выбрана дважды. */
export function rentTotal(t: Trip, items: string[]): number | null {
  if (new Set(items).size !== items.length) return null;
  let sum = 0;
  for (const i of items) { const r = t.rent.find(x => x.item === i); if (!r) return null; sum += r.price; }
  return sum;
}
/** Что турист берёт своё: список снаряжения без взятого напрокат. */
export const ownGear = (t: Trip, rented: string[]) => t.gear.filter(g => !rented.includes(g));
/** Строки оплаты места: цена без неустойки (плюс прокат) и неустойка (если есть). */
export const tourLines = (t: Trip, rented: string[] = []): number[] => {
  const r = rentTotal(t, rented) ?? 0;
  return t.no_show > 0 ? [t.price.amount - t.no_show + r, t.no_show] : [t.price.amount + r];
};
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Котировка гида на одно место: тур, цена, группа сети, ключ сделки и адрес. */
export interface TourQuoteTerms { trip: Trip; group: string; hold: string; deal_key: Did; pay_to: ShieldedAddress }
export interface TourPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
