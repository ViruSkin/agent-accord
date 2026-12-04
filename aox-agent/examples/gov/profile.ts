// Профиль gov/v0 (aox-protocol/spec/domains/gov): государственные услуги — справки, выписки, разрешения. Заявитель
// платит пошлину в эскроу, ведомство выдаёт документ к сроку по закону; не выдало — пошлина назад сама, а просрочка
// остаётся в сети. Нужные для услуги документы других ведомств заявитель предъявляет сам — без бумаг и походов.
// Документ ведомство может отозвать (spec 09 §Отзыв документа); выданное на основании отозванного — отзывается следом.
// Одинаков у обеих сторон: копии в aox-node/examples/gov и aox-agent/examples/gov. ADR 0039
import { canonicalBytes, toB64u, type Did, type Json, type Credential, type Disclosure, type DocumentPresentation } from 'aox-core';
import type { PlanPublic, ShieldedAddress } from '../../../aox-chain/src/index.ts';

export const PROFILE = 'gov/v0';
/** Утверждение в паспорте организации: какое это ведомство (business, fire, health…). Даёт реестр государства. */
export const AGENCY_CLAIM = 'agency';
export interface Money { amount: number; currency: string }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/** Какой документ нужен для услуги: вид, какое ведомство должно его подписать и какие поля показать (только они). */
export interface Requirement { type: string; agency: string; fields: string[] }
/** Услуга ведомства: что выдаёт, пошлина, срок по закону, срок действия документа, что нужно предъявить. */
export interface GovService { code: string; title: string; doc_type: string; fee: Money; term_ms: number; ttl_ms: number; requires: Requirement[] }

/**
 * План: пошлина ведомству, когда оно выдало документ (факт issued, about — отпечаток документа). Всё назад — если к сроку
 * по закону документа нет или ведомство отказало (факт refused с причиной).
 */
export function govPlan(term_ms: number): PlanPublic {
  const issued = { fact: 'issued', by: 'agency' };
  return {
    payer: 'applicant',
    payouts: [{ to: 'agency', release: issued }],
    refund_all: { any: [{ all: [{ deadline: { ms: term_ms } }, { not: issued }] }, { all: [{ fact: 'refused', by: 'agency' }, { not: issued }] }] },
  } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Котировка ведомства: услуга с пошлиной (открыта — это закон), срок, что предъявить, паспорт ведомства. */
export interface AgencyQuoteTerms { service: string; title: string; doc_type: string; fee: Money; term_ms: number; requires: Requirement[]; credential: BundleT; deal_key: Did; pay_to: ShieldedAddress }
export interface GovPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
/** Что заявитель кладёт в предложение (запечатано для ведомства): паспорт и предъявленные документы. */
export interface Application { credential: BundleT; documents: DocumentPresentation[] }
