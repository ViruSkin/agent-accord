// The news sphere (news/v0, ADR 0020): facts and stories of sources, responses (comments, reactions, checks).
// Shared by the source, the indexer and the person's agent: names of schemas and types, record bodies, the participant's anchor.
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
  /** Capture proofs (as a string, captureToken): the device signed the image from evidence, the time and the place. */
  captures?: string[];
  /** Witness bond (bond/v0) at the indexer: the author's money stands behind the fact and can be lost by an arbiter's ruling. */
  bond?: string;
}
export interface Story {
  code: string; title: string; text: string; form: 'report' | 'analysis' | 'opinion'; status: Status;
  facts?: RecordId[]; topics?: string[]; tags?: string[]; zone?: Geo; lang?: string; note?: string;
  /** Paid story: text is the introduction, the source sells the full text (a purchase forever, ADR 0017). */
  price?: { amount: number; currency: string };
}
/** Translation of a record: whoever translated it signed it. */
export interface Translation { code: string; of: RecordId; lang: string; title?: string; text: string }
/** Source card: who it is, what it writes about, where (coverage area). */
export interface SourceCard { code: string; name: string; about?: string; topics?: string[]; zone?: Geo; lang?: string[] }
/**
 * Indexer rules. witness_facts_per_hour — how many facts per hour a person (an eyewitness, without an organization passport) may
 * report; an eyewitness fact must have a place and at least one piece of evidence.
 */
export interface NewsRules {
  comments_per_hour: number; reactions: string[]; witness_facts_per_hour: number;
  /** Optional witness bond: with it the limit is higher (facts_per_hour); for a false fact the bond is lost by an arbiter's ruling. */
  witness_bond?: { deposit: { amount: number; currency: string }; term_ms: number; arbiter_fee_max: number; facts_per_hour: number };
}

/** Claims the person discloses to a news indexer: the sphere anchor (without name or document). */
export const PERSON_DISCLOSE = ['anchor_news'];

/**
 * Who is behind an account: the person's anchor in the news sphere, or an organization by its registration number. However many accounts
 * one person or one newsroom has, the anchor is the same. With neither, the did itself (unconfirmed).
 */
export function anchorOf(claims: Record<string, Json>, did: Did): string {
  if (typeof claims.anchor_news === 'string') return claims.anchor_news;
  if (typeof claims.registration_number === 'string') return `org:${claims.registration_number}`;
  return `did:${did}`;
}
