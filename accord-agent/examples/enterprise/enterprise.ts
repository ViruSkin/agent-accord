// Example: an enterprise whose people spend its money by its rules (ADR 0127, 0128). Two things that do not replace each other:
// a power of attorney from the enterprise — the deal is concluded in its name; a joint purse — whose money it is and who has to agree.
// The enterprise itself does not vote: its people do.
import type { Did, HeldDocument, PowerScope, PurseCharter, PurseMember, PurseMoney } from 'accord-core';
import type { Agent } from '../../src/agent.ts';

type Pace = { count: number; ms: number };
export interface Buyer { member: PurseMember; /** At most this at once without asking. */ alone: PurseMoney; per?: Pace }
export interface EnterprisePlan {
  name: string;
  directors: PurseMember[];
  accountants: PurseMember[];
  buyers: Buyer[];
  /** Up to this amount any one accountant or director agrees; above it — one more of them. */
  one_signature: PurseMoney;
}
const DAY = 86_400_000;
const aloneRule = (b: Buyer) => ({ name: `${b.member.name} alone`, of: [b.member.did], votes: 1, max: b.alone, per: b.per ?? { count: 10, ms: DAY } });

/** Whoever leaves takes nothing: the money is the enterprise's. The directors change the rules: who can do that can also take the money, so there are better two of them. */
export function enterpriseCharter(p: EnterprisePlan): PurseCharter {
  const signers = [...p.accountants, ...p.directors].map(m => m.did);
  if (signers.length < 2) throw new Error('two signatures need at least two people: an accountant and a director');
  return { name: p.name, members: [...p.directors, ...p.accountants, ...p.buyers.map(b => b.member)], share: 'none', change: { of: p.directors.map(m => m.did), votes: p.directors.length },
    rules: [...p.buyers.map(aloneRule), { name: 'one signature', of: signers, votes: 1, max: p.one_signature }, { name: 'two signatures', of: signers, votes: 2 }] };
}

/** The enterprise's node (Node of accord-node): it signs powers of attorney with the enterprise's passport. */
export interface Enterprise { did: Did; grantPower(rep: Did, scope: PowerScope, o: { ttlMs: number }): HeldDocument; powersGranted(): HeldDocument[]; revokePower(id: string): Promise<{ ok: boolean; error?: string | null }> }

/** A new buyer: a power of attorney for these spheres and a rule of their own. The document goes to their agent (acceptPower). */
export function hireBuyer(company: Enterprise, director: Agent, purse: string, b: Buyer, o: { profiles: string[]; ttlMs?: number }): HeldDocument {
  director.purses.invite(purse, b.member, c => ({ ...c, rules: [aloneRule(b), ...c.rules] }));
  return company.grantPower(b.member.did, { profiles: o.profiles, roles: ['buyer'] }, { ttlMs: o.ttlMs ?? 365 * DAY });
}
/** Another limit for a buyer. */
export async function setLimit(director: Agent, purse: string, b: Buyer): Promise<void> {
  const c = director.purses.charter(purse), name = aloneRule(b).name;
  if (!c.rules.some(r => r.name === name)) throw new Error('this buyer has no rule of their own');
  await director.purses.change(purse, { ...c, rules: c.rules.map(r => r.name === name ? aloneRule(b) : r) });
}
/** Dismissal: first the name of the enterprise, then its money. Returns the purse the others go on with. */
export async function dismiss(company: Enterprise, director: Agent, purse: string, who: Did): Promise<string> {
  for (const h of company.powersGranted()) if (h.document.holder === who && Date.parse(h.document.expires_at) > Date.now()) {
    const r = await company.revokePower(h.document.id);
    if (!r.ok) throw new Error(`the power of attorney was not revoked: ${r.error}`);
  }
  return director.purses.remove(purse, who);
}

export interface Department { name: string; /** Enterprise people who set the budget and see everything; the first of them sends it. */ managers: PurseMember[]; /** Decides within the department: any sum the budget has. */ head: PurseMember; buyers?: Buyer[]; amount: PurseMoney; period?: 'month' | number }
/** A department with a budget of its own out of the enterprise's purse (ADR 0129): it cannot spend more than that, what is left goes back. Propose it as the first manager. */
export function departmentCharter(manager: Agent, purse: string, d: Department): PurseCharter {
  const of = d.managers.map(m => m.did), rest = 'managers';
  return { name: d.name, members: [...d.managers, d.head, ...(d.buyers ?? []).map(b => b.member)], share: 'none', change: { of, votes: of.length },
    budget: manager.purses.budgetFrom(purse, d.amount, { rule: rest, period: d.period ?? 'month' }),
    rules: [...(d.buyers ?? []).map(aloneRule), { name: 'head of the department', of: [d.head.did], votes: 1 }, { name: rest, of, votes: 1 }] };
}
