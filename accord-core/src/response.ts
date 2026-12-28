// Response: a participant's record about someone else's record. spec: 02 §Response; ADR 0020
// A comment (and a reply to a comment — a discussion tree), a reaction, a check with evidence — one mechanism for any
// records: news, listings, posts, profiles. A response lives in the journal of whoever wrote it; nobody else can delete
// it. What to show is decided by the indexer (by its rules), the source (on its side) and the person's agent (to their
// taste).
import type { SchemaBody } from './schema.ts';
import type { Did } from './identity.ts';
import type { RecordId } from './record.ts';

export const RESPONSES_SCHEMA_NAME = 'accord.responses';
export const RT_COMMENT = 'response.comment';
export const RT_REACTION = 'response.reaction';
export const RT_CHECK = 'response.check';
export const RESPONSE_TYPES = [RT_COMMENT, RT_REACTION, RT_CHECK] as const;
/** Conclusion of a check: confirmed, disputed, misleading (true, but lacks context), cannot be checked. */
export const CHECK_VERDICTS = ['confirmed', 'disputed', 'misleading', 'unverifiable'] as const;
export type CheckVerdict = typeof CHECK_VERDICTS[number];

/** Common to all responses: which record it is about and whose it is. */
interface About { about: RecordId; about_author: Did }
/** parent — a reply to another comment (the same about). */
export interface CommentBody extends About { text: string; parent?: RecordId }
/** One reaction per record from an author: a new one replaces the previous (the key is about). value is set by the indexer or the sphere. */
export interface ReactionBody extends About { value: string }
/** One check per record from an author: a new one replaces the previous. evidence — records (sha256:…) and links the conclusion is based on. */
export interface CheckBody extends About { verdict: CheckVerdict; text: string; evidence: string[] }

const about = {
  about: { type: 'ref', required: true, filter: true, description: 'the record being responded to' },
  about_author: { type: 'did', required: true, filter: true, description: 'author of that record' },
} as const;

/**
 * Standard schema of responses. An indexer publishes it next to its own schemas — and responses about records of its sphere
 * are found by the same search (filter about = record id). Restrictions (limits, who may respond) are the indexer's rules.
 */
export const RESPONSES_SCHEMA: SchemaBody = {
  v: 0, name: RESPONSES_SCHEMA_NAME, version: '0.1',
  description: 'Responses to records of other participants: comments and replies, reactions, checks with evidence (ADR 0020).',
  record_types: {
    [RT_COMMENT]: { description: 'Comment; parent — a reply to another comment', fields: {
      ...about,
      text: { type: 'text', required: true, search: true, min: 1, max: 4000 },
      parent: { type: 'ref', filter: true },
    } },
    [RT_REACTION]: { description: 'Reaction: one per record from an author, a new one replaces the previous', key: 'about', fields: {
      ...about,
      value: { type: 'string', required: true, filter: true, min: 1, max: 40 },
    } },
    [RT_CHECK]: { description: 'Check: a conclusion and evidence; one per record from an author', key: 'about', fields: {
      ...about,
      verdict: { type: 'enum', values: [...CHECK_VERDICTS], required: true, filter: true },
      text: { type: 'text', required: true, search: true, min: 1, max: 4000 },
      evidence: { type: 'array', required: true, min: 1, max: 20, items: { type: 'string', min: 1, max: 500 } },
    } },
  },
} as unknown as SchemaBody;
