// The person's joint purses (spec 01 §Joint purse, ADR 0127): the AI proposes, every member's person decides on their own page.
import { z } from 'zod';
import { charterErrors, type Did, type Json, type PurseCharter, type PurseMember, type PurseMoney } from 'accord-core';
import { told } from './on-behalf.ts';
import type { Gateway } from './gateway.ts';
import { askHuman, type Tool } from './tools.ts';
import { FOREVER_MS, describeCharter } from '../../accord-agent/src/index.ts';

/** Questions of the other members become confirmations of the person. */
export function watchPurses(gw: Gateway): () => void {
  const P = gw.agent.purses;
  return P.onQuestion(q => {
    if ((q.details as { notice?: boolean } | null)?.notice) { gw.push('purse.notice', { purse: q.purse, title: q.title }); void P.answer(q.id, true); return; }
    gw.requestConfirmation(q.title, { purse: q.purse, from: q.from, ...(q.details as Record<string, Json>) }, async () => { await P.answer(q.id, true); return { answered: 'yes' }; }, () => { void P.answer(q.id, false).catch(() => {}); });
  });
}

const money = z.object({ amount: z.number().int().positive().describe('in minor units (cents, satang)'), currency: z.string() });
const who = z.object({ of: z.array(z.string()), votes: z.number().int().positive() });
const deciding = z.union([who, z.object({ weights: z.record(z.string(), z.number().int().nonnegative()), bp: z.number().int().min(0).max(9999) })]);
const rule = who.extend({ name: z.string(), max: money.optional(), per: z.object({ count: z.number().int().positive(), ms: z.number().int().positive() }).optional() });
const said = (m: PurseMoney) => `${m.amount / 100} ${m.currency}`;

export function purseTools(gw: Gateway): Tool[] {
  const P = gw.agent.purses;
  const nameOf = (id: string) => P.charter(id).name;
  return [{
    name: 'accord_purses', title: 'Joint purses',
    description: 'Money the person shares with others (a family, flatmates, friends on a trip, a workplace): balances, members and what they put in, rules, the account book, what common devices have bought. unexplained — spendings nobody has told about.',
    input: z.object({}),
    async run() { return { purses: await Promise.all(P.ids().map(async id => ({ ...await P.view(id), bought_by_devices: await Promise.all(gw.agent.onBehalf.list().filter(d => P.idOf(gw.agent.backTo(d.id).owner) === id).map(d => told(gw, d))) }))), budgets_agreed: P.budgets() } as unknown as Json; },
  }, {
    name: 'accord_purse_propose', title: 'Share a purse',
    description: 'Propose a joint purse. members — everyone with their did, address of the gateway and a name, the person included. rules — who may spend: of (dids), votes (how many of them must agree), max per operation, per (at most count times in ms); a purchase goes by the fitting rule that needs the fewest other people. change — who changes the members and the rules. share — what a member who leaves takes: contributed (in proportion), equal, none. The network enforces the rules. The person confirms it, then every member does.',
    input: z.object({ name: z.string(), members: z.array(z.object({ name: z.string(), did: z.string(), url: z.string() })).min(1), share: z.enum(['contributed', 'equal', 'none']),
      rules: z.array(rule).min(1), change: deciding.describe('who changes the members and the rules: of and votes, or the assembly of all members: weights (did → shares), adopted by more than bp / 10000 of them'),
      budget: z.object({ from_purse: z.string(), amount: money, every: z.union([z.literal('month'), z.number().int().positive().describe('days')]).optional().describe('without it — once, until ends'), starts: z.string().optional().describe('ISO date'), ends: z.string().optional().describe('ISO date'), rule: z.string().describe('name of a rule of this purse without max and per: by its votes the rest goes back') }).optional()
        .describe('a budget (a department, a trip): a part of another purse the person is a member of, filled up anew every period, the rest goes back. The members of that purse agree once') }),
    async run(x) {
      const { budget: b, ...rest } = x as { budget?: { from_purse: string; amount: PurseMoney; every?: 'month' | number; starts?: string; ends?: string; rule: string } };
      const c = { ...rest, ...(b ? { budget: P.budgetFrom(b.from_purse, b.amount, { rule: b.rule, period: b.every === undefined ? null : b.every === 'month' ? 'month' : b.every * 86_400_000, ...(b.starts ? { from: new Date(b.starts) } : {}), ...(b.ends ? { ends: new Date(b.ends) } : {}) }) } : {}) } as unknown as PurseCharter;
      const e = charterErrors(c);
      if (e.length) throw new Error(e.join('; '));
      return askHuman(gw, `Share the purse "${c.name}" with ${c.members.filter(m => m.did !== gw.did).map(m => m.name).join(', ')}`, { members: c.members as unknown as Json, rules: describeCharter(c) }, async () => { P.propose(c); return { proposed: c.name, next: 'It opens when every member has agreed; see accord_purses.' }; });
    },
  }, {
    name: 'accord_purse_put', title: 'Put money into a joint purse',
    description: 'From the person\'s own wallet; from then on it is spent by the purse\'s rules. The person confirms it.',
    input: z.object({ purse: z.string(), money }),
    async run(x) {
      const id = String(x.purse), m = x.money as PurseMoney;
      return askHuman(gw, `Put ${said(m)} into "${nameOf(id)}"`, { purse: id, ...m }, async () => { const r = await P.put(id, m); if (!r.ok) throw new Error(r.error ?? 'the network did not accept the payment'); return { put: said(m) }; });
    },
  }, {
    name: 'accord_purse_pay', title: 'Pay a member from a joint purse',
    description: 'Money taken out to a member\'s own wallet (for example, they paid for everybody). It goes by the purse\'s rules, like a purchase. The person confirms it, then as many members as the rule needs.',
    input: z.object({ purse: z.string(), member: z.string().describe('did'), money, title: z.string().describe('what for') }),
    async run(x) {
      const id = String(x.purse), m = x.money as PurseMoney, who = P.charter(id).members.find(y => y.did === x.member);
      if (!who) throw new Error('no such member');
      return askHuman(gw, `"${nameOf(id)}": pay ${said(m)} to ${who.name} — ${String(x.title)}`, { purse: id, member: who.did, ...m }, async () => { const r = await P.pay(id, P.memberAddress(id, who.did), m, String(x.title)); if (!r.ok) throw new Error(r.error ?? 'the network did not accept the payment'); return { paid: said(m) }; });
    },
  }, {
    name: 'accord_purse_change', title: 'Change the rules of a joint purse, invite a member',
    description: 'invite — a new member (name, did, url of their gateway): they agree first, then the members named in change vote; a new member sees the whole account book. rules, change — the complete new ones; without them the present ones stay. To part with a member use accord_purse_leave. The person confirms it.',
    input: z.object({ purse: z.string(), invite: z.object({ name: z.string(), did: z.string(), url: z.string() }).optional(), rules: z.array(rule).min(1).optional(), change: deciding.optional() }),
    async run(x) {
      const id = String(x.purse), m = x.invite as PurseMember | undefined, set = (c: PurseCharter): PurseCharter => ({ ...c, ...(x.rules ? { rules: x.rules as PurseCharter['rules'] } : {}), ...(x.change ? { change: x.change as PurseCharter['change'] } : {}) });
      if (!m && !x.rules && !x.change) throw new Error('nothing to change');
      const now = P.charter(id), next = set(m ? { ...now, members: [...now.members, m] } : now), e = charterErrors(next);
      if (e.length) throw new Error(e.join('; '));
      return askHuman(gw, m ? `"${now.name}": invite ${m.name}` : `"${now.name}": new rules`, { purse: id, rules: describeCharter(next), rules_now: describeCharter(now) }, async () => {
        if (m) { P.invite(id, m, set); return { invited: m.name, next: 'After they agree the members vote; see accord_purses.' } as Json; }
        await P.change(id, set(P.charter(id))); return { changed: now.name };
      });
    },
  }, {
    name: 'accord_purse_motion', title: 'Propose to the assembly of a purse',
    description: 'For a purse decided by an assembly (owners of a building, a cooperative). A decision in words, or with set_aside — a right to pay once: a deal with this party (did), not more than max. Adopted when enough weight is for it; the other members answer on their pages, the state is in accord_purses (motions). The person confirms the proposal, this is their vote for it.',
    input: z.object({ purse: z.string(), title: z.string().min(1).max(200), text: z.string().max(5000).optional(), days: z.number().int().positive().max(365).optional().describe('14 by default'), set_aside: z.object({ party: z.string(), max: money, confirm: z.number().int().positive().max(32).optional().describe('how many members\' agents confirm the payment; by default more than a half of the members, at most five') }).optional() }),
    async run(x) {
      const id = String(x.purse), title = String(x.title), now = P.charter(id), s = x.set_aside as { party: Did; max: PurseMoney; confirm?: number } | undefined, of = now.members.map(m => m.did);
      const charter = s ? { ...now, rules: [...now.rules, { name: title, of, votes: s.confirm ?? Math.min(5, Math.floor(of.length / 2) + 1), max: s.max, per: { count: 1, ms: FOREVER_MS }, only: s.party }] } : undefined, e = charter ? charterErrors(charter) : [];
      if (e.length) throw new Error(e.join('; '));
      return askHuman(gw, `"${now.name}": propose — ${title}`, { purse: id, ...(x.text ? { text: String(x.text) } : {}), ...(s ? { pay_once: said(s.max), to: s.party } : {}) }, async () => ({ motion: await P.motion(id, { title, ...(x.text ? { text: String(x.text) } : {}) }, { ...(charter ? { charter } : {}), ...(x.days ? { until: new Date(Date.now() + Number(x.days) * 86_400_000) } : {}) }) }));
    },
  }, {
    name: 'accord_purse_budget_stop', title: 'End a budget',
    description: 'purse — a purse with a budget the person manages: it ends now, the rest goes back. Or ref (budgets_agreed in accord_purses) — take back the person\'s consent to a budget out of a purse of theirs: the next part needs a new one. The person confirms it.',
    input: z.object({ purse: z.string().optional(), ref: z.string().optional() }),
    async run(x) {
      if (!x.purse === !x.ref) throw new Error('either purse or ref');
      if (x.purse) { const id = String(x.purse); return askHuman(gw, `End the budget "${nameOf(id)}"`, { purse: id }, async () => { await P.endBudget(id); return { ended: id }; }); }
      const b = P.budgets().find(y => y.ref === x.ref);
      if (!b) throw new Error('there is no such consent');
      return askHuman(gw, `Take back the consent to the budget "${b.name}"`, b as unknown as Json, async () => { P.withdrawBudget(b.ref); return { withdrawn: b.name }; });
    },
  }, {
    name: 'accord_purse_leave', title: 'Leave a joint purse, or part with a member',
    description: 'Without member — the person leaves: the others vote for their share. With member (did) — that member is parted with: their vote stops counting at once, their share goes to their wallet, the rest moves to a new purse they cannot see. The person confirms it.',
    input: z.object({ purse: z.string(), member: z.string().optional() }),
    async run(x) {
      const id = String(x.purse), who = x.member ? P.charter(id).members.find(y => y.did === x.member) : null;
      if (x.member && !who) throw new Error('no such member');
      return askHuman(gw, who ? `"${nameOf(id)}": part with ${who.name}` : `Leave the purse "${nameOf(id)}"`, { purse: id, ...(who ? { member: who.did } : {}) }, async () => { if (who) return { purse: await P.remove(id, who.did as Did) } as Json; P.leave(id); return { next: 'The others have been told; the share comes to the wallet when they vote for it.' }; });
    },
  }];
}
