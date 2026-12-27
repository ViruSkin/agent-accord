// Профиль gov/v0 (accord-protocol/spec/domains/gov): государственные услуги — справки, выписки, разрешения. Заявитель
// платит пошлину в эскроу, ведомство выдаёт документ к сроку по закону; не выдало — пошлина назад сама, а просрочка
// остаётся в сети. Нужные для услуги документы других ведомств заявитель предъявляет сам — без бумаг и походов.
// Документ ведомство может отозвать (spec 09 §Отзыв документа); выданное на основании отозванного — отзывается следом.
// Одинаков у обеих сторон: копии в accord-node/examples/gov и accord-agent/examples/gov. ADR 0039
import { canonicalBytes, toB64u, type Did, type Json, type Credential, type Disclosure, type DocumentPresentation } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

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
export function govPlan(term_ms: number, appeal?: AppealRules): PlanPublic {
  const issued = { fact: 'issued', by: 'agency' };
  if (!appeal) return {
    payer: 'applicant',
    payouts: [{ to: 'agency', release: issued }],
    refund_all: { any: [{ all: [{ deadline: { ms: term_ms } }, { not: issued }] }, { all: [{ fact: 'refused', by: 'agency' }, { not: issued }] }] },
  } as PlanPublic;
  // с обжалованием (ADR 0046): отказ возвращает пошлину не сразу, а когда срок жалобы прошёл без жалобы; жалоба ждёт суда
  const appealed = { fact: 'appealed', by: 'applicant' }, upheld = { fact: 'upheld', by: 'court' }, annulled = { fact: 'annulled', by: 'court' };
  return {
    payer: 'applicant',
    payouts: [{ to: 'agency', release: issued }],
    refund_all: { any: [
      { all: [{ deadline: { ms: term_ms } }, { not: issued }, { not: appealed }] },
      { all: [{ fact: 'refused', by: 'agency' }, { after: { fact: 'refused', by: 'agency', ms: appeal.appeal_ms } }, { not: appealed }, { not: issued }] },
      { all: [upheld, { not: issued }] },
      // суд отменил отказ, а ведомство не выдало к сроку — пошлина назад, неисполнение решения остаётся в сети
      { all: [annulled, { after: { fact: 'annulled', by: 'court', ms: appeal.redo_ms } }, { not: issued }] },
      // суд не решил к сроку — пошлина назад
      { all: [appealed, { after: { fact: 'appealed', by: 'applicant', ms: appeal.court_ms } }, { not: upheld }, { not: annulled }, { not: issued }] },
    ] },
  } as PlanPublic;
}

/** Правила обжалования — закон, их называет суд в котировке: срок жалобы после отказа, срок решения, срок исполнения. */
export interface AppealRules { appeal_ms: number; court_ms: number; redo_ms: number }
/** Котировка суда: его паспорт (organization с agency = 'court'), правила, ключ роли. */
export interface CourtQuoteTerms { rules: AppealRules; credential: BundleT; deal_key: Did }
export const COURT = 'court';
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Котировка ведомства: услуга с пошлиной (открыта — это закон), срок, что предъявить, паспорт ведомства. */
export interface AgencyQuoteTerms { service: string; title: string; doc_type: string; fee: Money; term_ms: number; requires: Requirement[]; credential: BundleT; deal_key: Did; pay_to: ShieldedAddress;
  /** Суд, где обжалуют отказ этого ведомства (по закону — по месту), и его адрес. */
  court?: { did: Did; url: string } }
export interface GovPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
/** Что заявитель кладёт в предложение (запечатано для ведомства): паспорт и предъявленные документы. */
export interface Application { credential: BundleT; documents: DocumentPresentation[] }
