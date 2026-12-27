// Профиль hire/v0 (accord-protocol/spec/domains/hire): наём и квалификация. Дипломы, лицензии и записи о работе —
// документы у владельца, выданные пачкой копий на одноразовые ключи (spec 09 §Несвязываемость): каждому работодателю —
// своя копия и свой одноразовый ключ отклика, только нужные поля. Сложив всё полученное, два работодателя не узнают,
// что откликался один человек. Отзыв лицензии — событие сети. Одинаков у обеих сторон: копии в
// accord-node/examples/hire и accord-agent/examples/hire. ADR 0040
import { canonicalBytes, utf8, concat, signBytes, verifyBytes, toB64u, fromB64u, hashId, type Did, type Json, type KeyPair, type DocumentPresentation, type Credential, type Disclosure } from 'accord-core';

export const PROFILE = 'hire/v0';
export const DOC = { diploma: 'hire.diploma', license: 'hire.license', reference: 'hire.reference' } as const;
/** Утверждения в паспорте организации: кто вправе подписывать дипломы и лицензии. */
export const ISSUER_CLAIM = { [DOC.diploma]: 'education', [DOC.license]: 'licensing', [DOC.reference]: 'organization' } as Record<string, string>;
export interface Money { amount: number; currency: string }
export interface Geo { lat_e6: number; lon_e6: number }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/** Что нужно для вакансии: вид документа, какие поля показать и каким значениям они должны быть равны. */
export interface Requirement { type: string; fields: string[]; match: Record<string, Json> }
export interface Vacancy { code: string; title: string; field: string; salary_from: Money; location: Geo; remote: boolean; requires: Requirement[] }

/** Вызов для кода владения в отклике: привязан к вакансии и ключу отклика — чужой отклик с ним не подать. */
export const applyChallenge = (vacancy: string, applicant: Did) => hashId({ vacancy, applicant });
/** Отклик: от одноразового ключа; копии документов, коды владения их ключами — для этого работодателя и вызова. */
export interface Application { vacancy: string; documents: { presentation: DocumentPresentation; proof: string }[] }

/** Привязка отклика к человеку при найме: ключ отклика подписывает did человека — работодатель знает, что это тот же. */
const LINK_DOMAIN = 'accord/hire-link/v0\n';
const linkBytes = (application: Did, person: Did, employer: Did) => concat(utf8(LINK_DOMAIN), canonicalBytes({ application, person, employer } as Json));
export const signLink = (appKeys: KeyPair, person: Did, employer: Did) => toB64u(signBytes(appKeys, linkBytes(appKeys.did, person, employer)));
export const linkOk = (application: Did, person: Did, employer: Did, sig: string) => { try { return verifyBytes(application, fromB64u(sig), linkBytes(application, person, employer)); } catch { return false; } };

/**
 * Запись о работе (ADR 0047): только эти поля. Ни причины увольнения, ни оценок, ни здоровья, ни зарплаты — их
 * в записи быть не может. Выдаётся с согласия работника: он видит черновик и сверяет его со своим договором.
 */
export const REFERENCE_FIELDS = ['employer', 'position', 'field', 'from', 'to'] as const;
export const MT_REFERENCE = 'hire.reference';
export function referenceErrors(fields: Record<string, Json>): string[] {
  const extra = Object.keys(fields).filter(k => !(REFERENCE_FIELDS as readonly string[]).includes(k));
  const missing = REFERENCE_FIELDS.filter(k => typeof fields[k] !== 'string');
  return [...extra.map(k => `в записи о работе нельзя писать «${k}»`), ...missing.map(k => `нет поля ${k}`)];
}

/** Котировка предложения о работе — только по отклику из шорт-листа: зарплата запечатана для двоих. */
export interface JobOfferTerms { vacancy: string; application: Did; title: string; salary: Json; start: string; trial_days: number }
