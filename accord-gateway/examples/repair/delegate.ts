// Repairs for delegates (ADR 0110): a machine that has found its own fault orders a repair (profile repair/v0, ADR 0108) and
// hands itself over. The price limit of the deal is what the rules or the person allowed, so an estimate within it is
// accepted at once; the workshop cannot take more. An act with new damage goes to the person.
import type { Did, HashId, Json } from 'accord-core';
import { quoteRepair, orderRepair, fetchActs, fetchEstimate, decide, isCovered, watchRepairs, type ArbiterChoice, type ChainRef } from '../../../accord-agent/examples/repair/repair.ts';
import { actHash } from '../../../accord-agent/examples/repair/profile.ts';
import { factsMatch } from 'accord-core';
import type { DelegateService } from '../../src/delegates.ts';

/** want: { item, work, value } — value is what the item is worth: the workshop deposits that much. */
export const repairForDelegates = (o: { chain: ChainRef; arbiters: ArbiterChoice; workshops: { did: Did; url: string }[] }): DelegateService => ({
  name: 'repair',
  async prepare(gw, want) {
    const need = { item: String(want.item ?? ''), work: String(want.work ?? ''), value: Number(want.value) };
    if (!need.item || !need.work || !Number.isSafeInteger(need.value) || need.value < 1) throw new Error('want: { item, work, value }');
    const quoted = await Promise.allSettled(o.workshops.map(w => quoteRepair(gw.agent, w, { ...need, max: Number.MAX_SAFE_INTEGER, arbiters: o.arbiters })));
    const c = quoted.flatMap(r => r.status === 'fulfilled' ? [r.value] : []).sort((a, b) => a.terms.limit.amount - b.terms.limit.amount)[0];
    if (!c) throw new Error(`no workshop gave a quote: ${(quoted[0] as PromiseRejectedResult | undefined)?.reason ?? 'none is set'}`);
    return {
      service: 'repair', seller: c.workshop, amount: c.terms.limit, title: `${need.work}: ${need.item}`,
      details: { workshop: c.workshop, ...need, price_limit: c.terms.limit, inspection_only: c.terms.inspection } as unknown as Json,
      valid_until: Date.parse(c.quote.expires_at), matches: f => factsMatch(need, f),
      async run() { return { agreement: await orderRepair(gw.agent, c, { chain: o.chain }), role: 'customer' }; },
    };
  },
  async act(gw, agreement, hash) {
    const id = agreement as HashId, { pending, handover } = await fetchActs(gw.agent, id);
    const item = (gw.agent.deals.agreement(id)!.offer.terms as { item?: unknown }).item;
    if (!pending || actHash(pending) !== hash || pending.item !== item) throw new Error('not the act of this deal');
    if (pending.kind === 'handover') { if (!isCovered(gw.agent, id)) throw new Error('the workshop has not made the deposit yet'); return true; }
    const fresh = pending.defects.filter(d => !handover?.defects.includes(d));
    return fresh.length ? { title: 'new damage in the return act', details: { new_damage: fresh, done: pending.done ?? null } } : true;
  },
  start(gw, mine) {
    watchRepairs(gw.agent, n => {
      gw.push(`repair.${n.kind}`, { agreement: n.id, reason: n.reason });
      if (n.kind === 'estimate' && mine(n.id)) void fetchEstimate(gw.agent, n.id).then(e => decide(gw.agent, n.id, e, true)).catch(e => gw.push('repair.error', { agreement: n.id, error: (e as Error).message }));
    });
  },
});
