// Профиль таможни при международной покупке (ADR 0048): счёт магазина — документ, пошлина по тарифу страны назначения,
// выпуск — документ таможни. Таможня — государственный орган (паспорт организации с утверждением customs = страна).
// Одинаков у сторон: копии в accord-node/examples/customs и accord-agent/examples/customs.
import { canonicalBytes, toB64u, type Json } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';
import type { Did, Credential, Disclosure } from 'accord-core';

export const PROFILE = 'customs/v0';
/** Утверждение в паспорте таможни: страна, где она взимает пошлину. */
export const CUSTOMS_CLAIM = 'customs';
export const INVOICE = 'commerce.invoice', RELEASE = 'customs.release';
export interface Money { amount: number; currency: string }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/** Строка счёта: позиция, код ТН ВЭД (HS), количество, стоимость строки. */
export interface InvoiceLine { code: string; hs: string; qty: number; value: number }
/** Поля счёта магазина (документ, владелец — покупатель): продавец, страна происхождения, сделка, строки, итог. */
export interface InvoiceFields { seller: string; origin: string; order: string; items: InvoiceLine[]; total: Money }
export const INVOICE_FIELDS = ['seller', 'origin', 'order', 'items', 'total'] as const;
/** Поля выпуска: отпечаток счёта, сделка, страна, уплаченная пошлина. */
export const RELEASE_FIELDS = ['invoice', 'order', 'country', 'duty'] as const;

/**
 * Тариф — закон, открыт: беспошлинный порог на посылку, ставки по началу кода HS (базисные пункты), ставка по умолчанию.
 * Пошлина считается одинаково у таможни и у покупателя.
 */
export interface Tariff { currency: string; de_minimis: number; rates: Record<string, number>; default_bp: number }
export function dutyOf(t: Tariff, f: InvoiceFields): number {
  if (f.total.currency !== t.currency) throw new Error('счёт не в валюте тарифа');
  if (f.total.amount <= t.de_minimis) return 0;
  return f.items.reduce((s, l) => {
    const key = Object.keys(t.rates).filter(p => l.hs.startsWith(p)).sort((a, b) => b.length - a.length)[0];
    return s + Math.round(l.value * (key ? t.rates[key]! : t.default_bp) / 10_000);
  }, 0);
}

/** План: пошлина таможне при выпуске (cleared); не выпустила к сроку или отказала — назад. */
export function customsPlan(term_ms: number): PlanPublic {
  const cleared = { fact: 'cleared', by: 'customs' };
  return {
    payer: 'importer',
    payouts: [{ to: 'customs', release: cleared }],
    refund_all: { any: [{ all: [{ deadline: { ms: term_ms } }, { not: cleared }] }, { all: [{ fact: 'refused', by: 'customs' }, { not: cleared }] }] },
  } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Котировка таможни: отпечаток счёта, пошлина, тариф (открыт), срок; без пошлины — выпуск сразу, запечатан для покупателя. */
export interface CustomsQuoteTerms { invoice: string; duty: Money; tariff: Tariff; term_ms: number; credential: BundleT; deal_key: Did; pay_to: ShieldedAddress; release?: Json }
