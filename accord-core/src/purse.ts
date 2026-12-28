// A joint purse: several agents act as one party with common money (spec 01 §Joint purse, ADR 0127). The network holds the money and
// counts the votes; this file has what the members' agents share: the charter they agree on, the messages, the choice of
// a rule and the share of the one who leaves. Who the members are to each other is not the network's or the core's business.
import { isDid, type Did } from './identity.ts';
import type { Json } from './canonical.ts';

/** Between members, sealed: PurseMessage. */
export const MT_PURSE = 'purse.message';

export interface PurseMoney { amount: number; currency: string }
export interface PurseMember { name: string; did: Did; url: string;
  /** The voting key, one per purse: on the network the member is known only by it. */ key?: Did;
  /** Where the member's share is paid. */ pay_to?: Json }
/** Who may spend, how much at once and how often. votes — how many of them must agree; the network enforces all of it. */
export interface PurseSpending { name: string; of: Did[]; votes: number; max?: PurseMoney; per?: { count: number; ms: number };
  /** Hides max on the network. */ salt?: string }
export interface PurseCharter { name: string; members: PurseMember[]; rules: PurseSpending[];
  /** Who changes the members and the rules. */ change: { of: Did[]; votes: number };
  /** What the one who leaves takes: in proportion to what they put in, an equal part, nothing. */ share: 'contributed' | 'equal' | 'none' }

/** One line of the common account book. cms — hashes of the notes or lines on the network behind it. */
export interface PurseEntry { id: string; at: string; by: Did; kind: 'put' | 'spent' | 'paid'; title: string; amount: number; currency: string; cms: string[]; escrow?: string;
  /** From the signed agreement of the deal, checked by each member's agent itself: the profile, the parties, in whose name it was concluded. */ deal?: Json;
  /** The deal is over: the money went to the seller or came back. */ outcome?: 'done' | 'returned' }

export function charterErrors(c: PurseCharter): string[] {
  const e: string[] = [];
  if (!c || typeof c.name !== 'string' || !c.name || !Array.isArray(c.members) || !Array.isArray(c.rules)) return ['{ name, members, rules, change, share }'];
  const dids = c.members.map(m => m.did), names = c.members.map(m => m.name);
  if (!dids.length || !dids.every(isDid) || new Set(dids).size !== dids.length) e.push('members: different dids');
  if (names.some(n => typeof n !== 'string' || !n) || new Set(names).size !== names.length) e.push('members: every one has their own name');
  const who = (x: { of: Did[]; votes: number } | undefined, at: string) => {
    if (!x || !Array.isArray(x.of) || !x.of.length || !x.of.every(d => dids.includes(d)) || new Set(x.of).size !== x.of.length) e.push(`${at}: of — different members`);
    else if (!Number.isSafeInteger(x.votes) || x.votes < 1 || x.votes > x.of.length) e.push(`${at}: votes — from 1 to ${x.of.length}`);
  };
  if (!c.rules.length) e.push('rules: at least one');
  if (new Set(c.rules.map(r => r.name)).size !== c.rules.length) e.push('rules: every one has its own name');
  for (const r of c.rules) {
    who(r, `rule "${r.name}"`);
    if (r.max !== undefined && !(Number.isSafeInteger(r.max.amount) && r.max.amount > 0 && typeof r.max.currency === 'string' && r.max.currency)) e.push(`rule "${r.name}": max — { amount, currency }`);
    if (r.per !== undefined && !(Number.isSafeInteger(r.per.count) && r.per.count > 0 && Number.isSafeInteger(r.per.ms) && r.per.ms > 0)) e.push(`rule "${r.name}": per — { count, ms }`);
  }
  who(c.change, 'change');
  if (!['contributed', 'equal', 'none'].includes(c.share)) e.push('share: contributed | equal | none');
  return e;
}
/** The charter as it was proposed: without what is filled in on joining. Two of them are the same agreement if this is the same. */
export const charterDraft = (c: PurseCharter): PurseCharter => ({ ...c, members: c.members.map(({ name, did, url }) => ({ name, did, url })), rules: c.rules.map(({ salt: _s, ...r }) => r) });

/** The rule to spend by: it allows the amount, its pace is not used up (left), and it needs the fewest other people; of equal ones — the one more people can vote by, not somebody's personal limit. null — no rule allows it. */
export function chooseSpending(c: PurseCharter, me: Did, m: PurseMoney, left: (rule: number) => boolean = () => true): { rule: number; others: number } | null {
  let best: { rule: number; others: number } | null = null;
  c.rules.forEach((r, rule) => {
    if (r.max && (r.max.currency !== m.currency || m.amount > r.max.amount)) return;
    if (!left(rule)) return;
    const others = r.votes - (r.of.includes(me) ? 1 : 0);
    if (!best || others < best.others || (others === best.others && r.of.length > c.rules[best.rule]!.of.length)) best = { rule, others };
  });
  return best;
}
/** What a member who leaves takes from what is in the purse now. put — how much each has put in, in this currency. */
export function leavingShare(c: Pick<PurseCharter, 'share' | 'members'>, who: Did, balance: number, put: Record<string, number>): number {
  if (c.share === 'none' || balance <= 0) return 0;
  if (c.share === 'equal') return Math.floor(balance / c.members.length);
  const all = Object.values(put).reduce((s, x) => s + x, 0);
  return all > 0 ? Number(BigInt(balance) * BigInt(put[who] ?? 0) / BigInt(all)) : 0;
}

/** The charter without a member: rules left with nobody are gone, the votes are at most as many as there are people. */
export function charterWithout(c: PurseCharter, did: Did): PurseCharter {
  const cut = <T extends { of: Did[]; votes: number }>(x: T): T => { const of = x.of.filter(d => d !== did); return { ...x, of, votes: Math.min(x.votes, of.length) }; };
  return { ...c, members: c.members.filter(m => m.did !== did), rules: c.rules.map(cut).filter(r => r.of.length), change: cut(c.change) };
}

/** What a member is asked to vote for, under which terms of the purse (n); lines, pay — the openings behind the hashes of the act; charter — of a change. */
export interface PurseAskAct { act: Json; n: number; lines?: Json; pay?: Json; charter?: PurseCharter }
export interface PurseAsk { id: string; purse: string; kind: 'spend' | 'pay' | 'change' | 'leave' | 'forward'; title: string; acts: PurseAskAct[]; until: string;
  /** The agreement behind the deal: the voter's agent checks the plan and the recipients against it. */ agreement?: Json }
export interface PurseWinding { pay: Json; votes: Json[] }
export type PurseMessage =
  | { t: 'invite'; ref: string; charter: PurseCharter }
  | { t: 'accept'; ref: string; key: Did; pay_to: Json }
  | { t: 'decline'; ref: string }
  /** The purse is open or its terms have changed; secret — the members' common one; replaces — a purse whose money moves here. */
  | { t: 'ready'; ref: string; purse: string; charter: PurseCharter; secret: string; entries: PurseEntry[]; /** Contributions the sender has seen come in. */ seen?: string[]; replaces?: string;
      /** What the members have voted to pay out of the purse replaced (a leaver's share, the rest): whoever stays can finish it. */ winding?: PurseWinding[] }
  | { t: 'ask'; ask: PurseAsk }
  /** votes — one per act of the question; null — no. */
  | { t: 'vote'; ask: string; votes: Json[] | null; reason?: string }
  | { t: 'withdrawn'; ask: string }
  | { t: 'entry'; purse: string; entry: PurseEntry; openings?: Json; agreement?: Json }
  | { t: 'leaving'; purse: string }
  | { t: 'removed'; purse: string }
  /** I am online at this address: send what has been waiting for me. */
  | { t: 'hello'; url: string };
