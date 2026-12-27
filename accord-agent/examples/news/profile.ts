// Сфера «новости» (news/v0, ADR 0020): факты и материалы источников, отклики (комментарии, реакции, проверки).
// Общее для источника, индексатора и агента человека: имена схем и типов, тела записей, якорь участника.
import type { Did, Json, RecordId } from 'accord-core';

export const SCHEMA = 'news';
export const FACT = 'news.fact';
export const STORY = 'news.story';
export const SOURCE = 'news.source';
export const TRANSLATION = 'news.translation';
export type Status = 'published' | 'withdrawn';
export interface Geo { lat_e6: number; lon_e6: number }

export interface Fact {
  code: string; what: string; kind: string; happened_at: string; status: Status;
  topics?: string[]; tags?: string[]; zone?: Geo; place?: string; lang?: string;
  based_on?: RecordId[]; evidence?: string[]; note?: string;
  /** Свидетельства съёмки (строкой, captureToken): устройство подписало снимок из evidence, время и место. */
  captures?: string[];
  /** Залог очевидца (bond/v0) у индексатора: за фактом стоят деньги автора, потерять их — по решению арбитра. */
  bond?: string;
}
export interface Story {
  code: string; title: string; text: string; form: 'report' | 'analysis' | 'opinion'; status: Status;
  facts?: RecordId[]; topics?: string[]; tags?: string[]; zone?: Geo; lang?: string; note?: string;
  /** Платный материал: text — вступление, полный текст продаёт источник (покупка навсегда, ADR 0017). */
  price?: { amount: number; currency: string };
}
/** Перевод записи: кто перевёл — тот и подписал. */
export interface Translation { code: string; of: RecordId; lang: string; title?: string; text: string }
/** Карточка источника: кто он, о чём пишет, где (зона охвата). */
export interface SourceCard { code: string; name: string; about?: string; topics?: string[]; zone?: Geo; lang?: string[] }
/**
 * Правила индексатора. witness_facts_per_hour — сколько фактов в час человек (очевидец, без паспорта организации) может
 * сообщить; у очевидца факт — только с местом и хотя бы одним доказательством.
 */
export interface NewsRules {
  comments_per_hour: number; reactions: string[]; witness_facts_per_hour: number;
  /** Залог очевидца по выбору: с ним лимит выше (facts_per_hour), за ложный факт залог теряется по решению арбитра. */
  witness_bond?: { deposit: { amount: number; currency: string }; term_ms: number; arbiter_fee_max: number; facts_per_hour: number };
}

/** Утверждения, которые человек раскрывает индексатору новостей: якорь сферы (без имени и документа). */
export const PERSON_DISCLOSE = ['anchor_news'];

/**
 * Кто стоит за аккаунтом: якорь человека в сфере news, организация — по регистрационному номеру. Сколько бы аккаунтов
 * ни было у одного человека или одной редакции — якорь один. Нет ни того ни другого — сам did (не подтверждён).
 */
export function anchorOf(claims: Record<string, Json>, did: Did): string {
  if (typeof claims.anchor_news === 'string') return claims.anchor_news;
  if (typeof claims.registration_number === 'string') return `org:${claims.registration_number}`;
  return `did:${did}`;
}
