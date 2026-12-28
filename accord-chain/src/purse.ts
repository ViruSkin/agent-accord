// Joint purse (spec 12 §Joint purse, ADR 0127): money of several participants that none of them holds alone. The network
// knows the members' one-time keys and the spending rules, and counts votes; amounts, names and limits stay hidden.
import { canonicalBytes, concat, hashId, isDid, signBytes, toB64u, utf8, type Did, type Json, type KeyPair } from 'accord-core';

/** A spending rule: at least min votes out of these keys; limit — the hidden most of one operation (null — any); per — at most count operations in ms. */
export interface PurseRule { of: Did[]; min: number; limit: string | null; per: { count: number; ms: number } | null }
export interface PurseTerms { members: Did[]; rules: PurseRule[]; /** Whose votes change the members and the rules. */ change: { of: Did[]; min: number } }
/** n — how many times the terms have changed: a vote counts only under the terms it was given for. used — when a paced rule was used; paid — notes already paid by votes. */
export interface PurseState extends PurseTerms { n: number; used: Record<string, number[]>; paid: Record<string, true>;
  /** How many times money has left the purse: a member that knows fewer purchases than this sees that something is not told. */ spent: number }
export interface PurseVote { by: Did; sig: string }

export const MAX_PURSE_MEMBERS = 32, MAX_PURSE_RULES = 16, MAX_PURSE_PACE = 100;

export function purseErrors(raw: unknown): string[] {
  const b = raw as Partial<PurseTerms> | null, out: string[] = [];
  if (!b || !Array.isArray(b.members) || b.members.length < 1 || b.members.length > MAX_PURSE_MEMBERS || !b.members.every(isDid) || new Set(b.members).size !== b.members.length) return [`members: from 1 to ${MAX_PURSE_MEMBERS} different keys`];
  const who = (x: { of?: unknown; min?: unknown } | null | undefined, at: string) => {
    if (!x || !Array.isArray(x.of) || !x.of.length || !x.of.every(d => b.members!.includes(d as Did)) || new Set(x.of).size !== x.of.length) out.push(`${at}.of: different members`);
    else if (!Number.isSafeInteger(x.min) || (x.min as number) < 1 || (x.min as number) > x.of.length) out.push(`${at}.min: from 1 to the number of members named`);
  };
  if (!Array.isArray(b.rules) || b.rules.length < 1 || b.rules.length > MAX_PURSE_RULES) return [`rules: from 1 to ${MAX_PURSE_RULES}`];
  b.rules.forEach((r, i) => {
    who(r, `rules[${i}]`);
    if (r?.limit !== null && !(typeof r?.limit === 'string' && /^0x[0-9a-f]{64}$/.test(r.limit) && BigInt(r.limit) > 1n)) out.push(`rules[${i}].limit: a hash or null`);
    if (r?.per !== null && !(Number.isSafeInteger(r?.per?.count) && r!.per!.count >= 1 && r!.per!.count <= MAX_PURSE_PACE && Number.isSafeInteger(r!.per!.ms) && r!.per!.ms >= 1)) out.push(`rules[${i}].per: { count, ms } or null`);
  });
  who(b.change, 'change');
  return out;
}

/** What a vote is for. A lock: the deal, the hash of its terms and its lines (their hashes hold the amounts and recipients). A payment: the very note. */
export const purseAct = {
  lock: (o: { escrow: string; plan?: unknown; keys?: unknown; role?: string; line_cm: string[]; line_index: number[] }): Json => ({ act: 'lock', escrow: o.escrow,
    ...(o.plan ? { terms: hashId({ plan: o.plan, keys: o.keys }) } : { role: o.role ?? null }), line_cm: o.line_cm, line_index: o.line_index }),
  pay: (cm: string, merge = false): Json => ({ act: merge ? 'merge' : 'pay', cm }),
  change: (t: PurseTerms): Json => ({ act: 'change', members: t.members, rules: t.rules, change: t.change } as unknown as Json),
};
export const purseVoteBytes = (chain: string, purse: string, n: number, act: Json): Uint8Array => concat(utf8('accord/purse-vote/v1\n'), canonicalBytes({ chain, purse, n, act }));
export const signPurseVote = (key: KeyPair, chain: string, purse: string, n: number, act: Json): PurseVote => ({ by: key.did, sig: toB64u(signBytes(key, purseVoteBytes(chain, purse, n, act))) });
