// Example: a family as one party on the joint purse of the core (spec 12 §Joint purse, ADR 0127). Only the charter is of this
// sphere: who spends how much by themselves, what is decided together, the children's pocket money. The network enforces it.
import type { Did, PurseCharter, PurseMember, PurseMoney } from 'accord-core';
import type { Agent } from '../../src/agent.ts';

export interface FamilyPlan {
  name: string;
  adults: PurseMember[];
  /** A child spends pocket money alone; for anything more any one adult has to agree. */
  children?: { member: PurseMember; pocket: PurseMoney; per?: { count: number; ms: number } }[];
  /** What any one adult buys without asking: at most this at once and so often. */
  freely: { max: PurseMoney; per?: { count: number; ms: number } };
  /** Up to this amount two adults decide; above it — all of them. Without it, everything above freely is decided by all. */
  two?: PurseMoney;
}
const DAY = 86_400_000;

export function familyCharter(f: FamilyPlan): PurseCharter {
  const adults = f.adults.map(m => m.did), kids = f.children ?? [];
  return { name: f.name, members: [...f.adults, ...kids.map(k => k.member)], share: 'contributed', change: { of: adults, votes: adults.length },
    rules: [
      { name: 'everyday', of: adults, votes: 1, max: f.freely.max, per: f.freely.per ?? { count: 5, ms: DAY } },
      ...(f.two && adults.length > 2 ? [{ name: 'decided by two', of: adults, votes: 2, max: f.two }] : []),
      { name: 'decided together', of: adults, votes: adults.length },
      ...kids.map(k => ({ name: `pocket money: ${k.member.name}`, of: [k.member.did] as Did[], votes: 1, max: k.pocket, per: k.per ?? { count: 1, ms: DAY } })),
    ] };
}

/** Money set aside once for one thing — a trip, a renovation (ADR 0129): any of these people spends it, what is left goes back to the family at the end. */
export function projectCharter(one: Agent, purse: string, o: { name: string; people: PurseMember[]; amount: PurseMoney; ends: Date }): PurseCharter {
  const of = o.people.map(m => m.did), rule = 'any of us';
  return { name: o.name, members: o.people, share: 'none', change: { of, votes: 1 }, budget: one.purses.budgetFrom(purse, o.amount, { rule, period: null, ends: o.ends }), rules: [{ name: rule, of, votes: 1 }] };
}
