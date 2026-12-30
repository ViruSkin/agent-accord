// A common purse on the screen: who put in how much, who voted how, what it was spent on. On the network none of this can be read;
// the demonstration shows what every member sees on their own phone.
import type { Did, Json } from 'accord-core';
import type { Agent } from '../../../accord-agent/src/index.ts';
import type { Site } from './site.ts';

export interface PurseScreen { /** Something has changed: look at the purse again. */ show(): Promise<void>; /** A member could not decide alone, and another one has answered. */ asked(who: string, title: string, by: string, ok: boolean): void }

export function purseScreen(s: Site, o: { id: string; name: string; kind: string; about: string; members: { a: Agent; name: string; share?: number }[]; purse: () => string }): PurseScreen {
  const profile: Record<string, Json> = { kind: o.kind, description: o.about }, asks: Json[] = [], name = (d: Did) => o.members.find(m => m.a.did === d)?.name ?? '';
  /** Rules name a contractor by its key and carry a number that makes them different: on the screen a name is enough. */
  const plain = (r: string) => r.replace(/ \d{13}/g, '').replace(/did:accord:(\w+)…?/g, (x, k: string) => s.who(k) ?? x);
  let added = false;
  return {
    asked(who, title, by, ok) { asks.unshift({ at: new Date().toISOString(), who, title, by, ok }); asks.length = Math.min(asks.length, 8); },
    async show() {
      const id = o.purse(), v = await o.members[0]!.a.purses.view(id);
      Object.assign(profile, { currency: s.currency, balance: v.balances[s.currency] ?? 0, rules: v.rules.map(plain), asks: [...asks],
        members: o.members.map(m => ({ name: m.name, did: m.a.did, put: v.members.find(x => x.did === m.a.did)?.put[s.currency] ?? 0, ...(m.share === undefined ? {} : { share: m.share }) })),
        entries: v.entries.slice(-14).reverse().map(e => ({ at: e.at, by: name(e.by), kind: e.kind, title: e.title, amount: e.amount, ...(e.escrow ? { deal: e.escrow } : {}), ...(e.outcome ? { outcome: e.outcome } : {}) })),
        motions: v.motions.sort((a, b) => Date.parse(b.close_at) - Date.parse(a.close_at)).slice(0, 6).map(m => ({ title: m.title, state: m.state, yes: m.yes, no: m.no, by: name(m.by),
          votes: o.members.map(x => ({ name: x.name, vote: x.a.purses.motions(id).find(y => y.id === m.id)?.mine ?? null })) })) } as unknown as Record<string, Json>);
      if (!added) { added = true; s.add({ id: o.id, role: 'purse', name: o.name, did: `purse:${o.id}` as Did, url: '', profile }); }
      s.introduce();
    },
  };
}
