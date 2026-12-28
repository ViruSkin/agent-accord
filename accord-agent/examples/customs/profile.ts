// Customs profile for an international purchase (ADR 0048): the shop's invoice is a document, the duty follows the tariff of the destination
// country, the release is a customs document. Customs is a state body (an organization passport with the claim customs = country).
// The same for both sides: copies in accord-node/examples/customs and accord-agent/examples/customs.
import { canonicalBytes, toB64u, type Json } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';
import type { Did, Credential, Disclosure } from 'accord-core';

export const PROFILE = 'customs/v0';
/** Claim in the customs passport: the country where it collects duty. */
export const CUSTOMS_CLAIM = 'customs';
export const INVOICE = 'commerce.invoice', RELEASE = 'customs.release';
export interface Money { amount: number; currency: string }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/** Invoice line: item, HS code, quantity, line cost. */
export interface InvoiceLine { code: string; hs: string; qty: number; value: number }
/** Fields of the shop's invoice (a document, the holder is the buyer): seller, country of origin, deal, lines, total. */
export interface InvoiceFields { seller: string; origin: string; order: string; items: InvoiceLine[]; total: Money }
export const INVOICE_FIELDS = ['seller', 'origin', 'order', 'items', 'total'] as const;
/** Release fields: invoice digest, deal, country, duty paid. */
export const RELEASE_FIELDS = ['invoice', 'order', 'country', 'duty'] as const;

/**
 * The tariff is law and is open: duty-free threshold per parcel, rates by HS code prefix (basis points), default rate.
 * Customs and the buyer calculate the duty in the same way.
 */
export interface Tariff { currency: string; de_minimis: number; rates: Record<string, number>; default_bp: number }
export function dutyOf(t: Tariff, f: InvoiceFields): number {
  if (f.total.currency !== t.currency) throw new Error('the invoice is not in the tariff currency');
  if (f.total.amount <= t.de_minimis) return 0;
  return f.items.reduce((s, l) => {
    const key = Object.keys(t.rates).filter(p => l.hs.startsWith(p)).sort((a, b) => b.length - a.length)[0];
    return s + Math.round(l.value * (key ? t.rates[key]! : t.default_bp) / 10_000);
  }, 0);
}

/** Plan: the duty goes to customs on release (cleared); not released in time or refused — back. */
export function customsPlan(term_ms: number): PlanPublic {
  const cleared = { fact: 'cleared', by: 'customs' };
  return {
    payer: 'importer',
    payouts: [{ to: 'customs', release: cleared }],
    refund_all: { any: [{ all: [{ deadline: { ms: term_ms } }, { not: cleared }] }, { all: [{ fact: 'refused', by: 'customs' }, { not: cleared }] }] },
  } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Customs quote: invoice digest, duty, tariff (open), term; with no duty — the release at once, sealed for the buyer. */
export interface CustomsQuoteTerms { invoice: string; duty: Money; tariff: Tariff; term_ms: number; credential: BundleT; deal_key: Did; pay_to: ShieldedAddress; release?: Json }
