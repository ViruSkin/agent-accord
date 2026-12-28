// Joint purse (spec 12 §Joint purse, ADR 0127): money of several participants that none of them holds alone. The network
// knows the members' one-time keys and the spending rules, and counts votes; amounts, names and limits stay hidden.
import { canonicalBytes, concat, hashId, isDid, signBytes, toB64u, utf8, type Did, type Json, type KeyPair } from 'accord-core';

/** A spending rule: at least min votes out of these keys; limit — the hidden most of one operation (null — any); per — at most count operations in ms. */
export interface PurseRule { of: Did[]; min: number; limit: string | null; per: { count: number; ms: number } | null }
/** Who changes the members and the rules: named people by their votes, or the assembly of all members — by a motion that needs more than bp / 10 000 of all the weight (weights go in the order of members). */
export type PurseChange = { of: Did[]; min: number } | { weights: number[]; bp: number };
export interface PurseTerms { members: Did[]; rules: PurseRule[]; change: PurseChange }
/** The purse that replaces another. base — the hash of its members' common secret, the network makes the owner of its notes out of it. */
export interface PurseMove { purse: string; base: string }
/** A proposal to the assembly. terms — new members and rules, in force in the very block the motion is adopted; note — the hash of its text. n — the terms it was proposed under. */
export interface PurseMotion { purse: string; n: number; terms: PurseTerms | null; note: string;
  /** Instead of terms: the purse is replaced by this one, and its money moves there (ADR 0131). */ move?: PurseMove; by: Did; opened_at: number; close_at: number; voted: Record<string, boolean>; yes: number; no: number; state: 'open' | 'adopted' | 'rejected' | 'void' }
/** n — how many times the terms have changed: a vote counts only under the terms it was given for. used — when a paced rule was used; paid — notes already paid by votes. */
export interface PurseState extends PurseTerms { n: number; used: Record<string, number[]>; paid: Record<string, true>;
  /** How many times money has left the purse: a member that knows fewer purchases than this sees that something is not told. */ spent: number;
  /** The purse has been replaced: its money goes only to this owner, by any one member. */ moved?: { purse: string; to: string } }
export interface PurseVote { by: Did; sig: string }

export const MAX_PURSE_MEMBERS = 256, /** Votes in one operation. */ MAX_PURSE_VOTES = 32, MAX_OPEN_MOTIONS = 32, MAX_WEIGHT = 1e9, MAX_PURSE_RULES = 16, MAX_PURSE_PACE = 100;

export function purseErrors(raw: unknown): string[] {
  const b = raw as Partial<PurseTerms> | null, out: string[] = [];
  if (!b || !Array.isArray(b.members) || b.members.length < 1 || b.members.length > MAX_PURSE_MEMBERS || !b.members.every(isDid) || new Set(b.members).size !== b.members.length) return [`members: from 1 to ${MAX_PURSE_MEMBERS} different keys`];
  const who = (x: { of?: unknown; min?: unknown } | null | undefined, at: string) => {
    if (!x || !Array.isArray(x.of) || !x.of.length || !x.of.every(d => b.members!.includes(d as Did)) || new Set(x.of).size !== x.of.length) out.push(`${at}.of: different members`);
    else if (!Number.isSafeInteger(x.min) || (x.min as number) < 1 || (x.min as number) > Math.min(x.of.length, MAX_PURSE_VOTES)) out.push(`${at}.min: from 1 to the number of members named, at most ${MAX_PURSE_VOTES}`);
  };
  if (!Array.isArray(b.rules) || b.rules.length < 1 || b.rules.length > MAX_PURSE_RULES) return [`rules: from 1 to ${MAX_PURSE_RULES}`];
  b.rules.forEach((r, i) => {
    who(r, `rules[${i}]`);
    if (r?.limit !== null && !(typeof r?.limit === 'string' && /^0x[0-9a-f]{64}$/.test(r.limit) && BigInt(r.limit) > 2n)) out.push(`rules[${i}].limit: a hash or null`);
    if (r?.per !== null && !(Number.isSafeInteger(r?.per?.count) && r!.per!.count >= 1 && r!.per!.count <= MAX_PURSE_PACE && Number.isSafeInteger(r!.per!.ms) && r!.per!.ms >= 1)) out.push(`rules[${i}].per: { count, ms } or null`);
  });
  if (b.change && 'weights' in b.change) {
    const { weights: w, bp } = b.change;
    if (!Array.isArray(w) || w.length !== b.members.length || !w.every(x => Number.isSafeInteger(x) && x >= 0 && x <= MAX_WEIGHT) || !w.some(x => x > 0)) out.push('change.weights: one for every member');
    if (!Number.isSafeInteger(bp) || bp < 0 || bp > 9999) out.push('change.bp: from 0 to 9999');
  } else who(b.change, 'change');
  return out;
}

/** What a vote is for. A lock: the deal, the hash of its terms and its lines (their hashes hold the amounts and recipients). A payment: the very note. */
export const purseAct = {
  lock: (o: { escrow: string; plan?: unknown; keys?: unknown; role?: string; line_cm: string[]; line_index: number[] }): Json => ({ act: 'lock', escrow: o.escrow,
    ...(o.plan ? { terms: hashId({ plan: o.plan, keys: o.keys }) } : { role: o.role ?? null }), line_cm: o.line_cm, line_index: o.line_index }),
  pay: (cm: string, merge = false): Json => ({ act: merge ? 'merge' : 'pay', cm }),
  move: (cm: string): Json => ({ act: 'move', cm }),
  motion: (m: { terms: PurseTerms | null; note: string; close_at: number; move?: PurseMove }): Json => ({ act: 'motion', terms: m.terms as unknown as Json, ...(m.move ? { move: m.move as unknown as Json } : {}), note: m.note, close_at: m.close_at }),
  vote: (motion: string, yes: boolean): Json => ({ act: 'vote', motion, yes }),
  change: (t: PurseTerms): Json => ({ act: 'change', members: t.members, rules: t.rules, change: t.change } as unknown as Json),
};
export const purseVoteBytes = (chain: string, purse: string, n: number, act: Json): Uint8Array => concat(utf8('accord/purse-vote/v1\n'), canonicalBytes({ chain, purse, n, act }));
export const signPurseVote = (key: KeyPair, chain: string, purse: string, n: number, act: Json): PurseVote => ({ by: key.did, sig: toB64u(signBytes(key, purseVoteBytes(chain, purse, n, act))) });
