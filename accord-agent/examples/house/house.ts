// Example: the owners of an apartment building as one party (ADR 0130). Everybody pays into one purse and sees every spending; the board
// spends small sums by itself; for anything large the assembly of owners, by their shares in the building, gives a right for once:
// this work, this contractor, not more than this sum. The network counts the votes and puts the right in force, the board cannot. The payment
// itself is confirmed by the agents of several owners: each compares the signed agreement with what was adopted, without asking its person again.
import type { Did, PurseCharter, PurseMember, PurseMoney } from 'accord-core';
import { FOREVER_MS, type Purses, type PurseView } from '../../src/purse.ts';

/** share — for example, the area of the flat: the weight of the vote and the part of the expenses. */
export interface Flat { owner: PurseMember; share: number }
export function houseCharter(h: { name: string; flats: Flat[]; board: Did[]; small: PurseMoney; /** More than this part of all shares decides, in 1/10000; by default a half. */ bp?: number }): PurseCharter {
  return { name: h.name, members: h.flats.map(f => f.owner), share: 'none', change: { weights: Object.fromEntries(h.flats.map(f => [f.owner.did, f.share])), bp: h.bp ?? 5000 },
    rules: [{ name: 'small expenses', of: h.board, votes: 1, max: h.small, per: { count: 10, ms: 30 * 86_400_000 } }] };
}
export interface Work { title: string; text?: string; contractor: Did; max: PurseMoney; /** How many owners' agents confirm the payment; by default more than half of the owners, at most five. */ confirm?: number }
/** Propose a work to the owners. If it is adopted, it can be paid for once, with any owners' agents confirming that the deal is the adopted one. */
export function proposeWork(p: Purses, purse: string, w: Work, until?: Date): Promise<string> {
  const c = p.charter(purse), of = c.members.map(m => m.did);
  return p.motion(purse, { title: w.title, ...(w.text ? { text: w.text } : {}) }, { ...(until ? { until } : {}),
    charter: { ...c, rules: [...c.rules, { name: w.title, of, votes: w.confirm ?? Math.min(5, Math.floor(of.length / 2) + 1), max: w.max, per: { count: 1, ms: FOREVER_MS }, only: w.contractor }] } });
}
/** A flat has a new owner: the same share, the former owner is out: the money moves to a purse they cannot see. The new owner agrees first, then the assembly votes. */
export function flatSold(p: Purses, purse: string, from: Did, to: PurseMember): string {
  return p.invite(purse, to, c => {
    const w = { ...(c.change as { weights: Record<Did, number>; bp: number }).weights }; w[to.did] = w[from]!; delete w[from];
    return { ...c, members: c.members.filter(m => m.did !== from), change: { ...(c.change as { bp: number }), weights: w }, rules: c.rules.map(r => ({ ...r, of: r.of.filter(d => d !== from) })).filter(r => r.of.length).map(r => ({ ...r, votes: Math.min(r.votes, r.of.length) })) };
  });
}
/** Who pays how much of a common expense, by shares; rounded up, so that the sum is enough. */
export function dues(c: PurseCharter, total: number): Record<Did, number> {
  const w = (c.change as { weights: Record<Did, number> }).weights, all = Object.values(w).reduce((s, x) => s + x, 0);
  return Object.fromEntries(Object.entries(w).map(([d, x]) => [d, Math.ceil(total * x / all)]));
}
/** Who has not paid all of it yet. title — what the contributions were for. */
export function owing(v: PurseView, c: PurseCharter, total: number, title: string): Record<string, number> {
  const due = dues(c, total), out: Record<string, number> = {};
  for (const m of c.members) { const left = due[m.did]! - v.entries.filter(e => e.kind === 'put' && e.by === m.did && e.title === title).reduce((s, e) => s + e.amount, 0); if (left > 0) out[m.name] = left; }
  return out;
}
