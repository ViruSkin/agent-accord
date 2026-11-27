// Сфера «новости» (news/v0, ADR 0020): факты и материалы источников, отклики (комментарии, реакции, проверки).
// Общее для источника, индексатора и агента человека: имена схем и типов, тела записей, якорь участника.
import type { Did, Json, RecordId } from 'aox-core';

export const SCHEMA = 'news';
export const FACT = 'news.fact';
export const STORY = 'news.story';
export const SOURCE = 'news.source';
export type Status = 'published' | 'withdrawn';
export interface Geo { lat_e6: number; lon_e6: number }

export interface Fact {
  code: string; what: string; kind: string; happened_at: string; status: Status;
  topics?: string[]; tags?: string[]; zone?: Geo; place?: string; lang?: string;
  based_on?: RecordId[]; evidence?: string[]; note?: string;
}
export interface Story {
  code: string; title: string; text: string; form: 'report' | 'analysis' | 'opinion'; status: Status;
  facts?: RecordId[]; topics?: string[]; tags?: string[]; zone?: Geo; lang?: string; note?: string;
}
/** Карточка источника: кто он, о чём пишет, где (зона охвата). */
export interface SourceCard { code: string; name: string; about?: string; topics?: string[]; zone?: Geo; lang?: string[] }
export interface NewsRules { comments_per_hour: number; reactions: string[] }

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
