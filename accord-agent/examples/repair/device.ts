// Repairs for a device agent (ADR 0110): a machine that has found its own fault orders a repair (profile repair/v0, ADR 0108)
// and hands itself over. The price limit of the deal is what the rules or the owner allowed, so an estimate within it is
// accepted at once. An act with new damage goes to the owner.
import { factsMatch, type Did, type HashId, type Json } from 'accord-core';
import { quoteRepair, orderRepair, fetchActs, fetchEstimate, decide, isCovered, watchRepairs, type ArbiterChoice, type ChainRef } from './repair.ts';
import { actHash, PAYOUT } from './profile.ts';
import { disputeKit } from '../dispute.ts';
import type { DeviceService } from '../../src/device.ts';

/** want: { item, work, value } — value is what the item is worth: the workshop deposits that much. */
export const repairForDevice = (o: { chain: ChainRef; arbiters: ArbiterChoice; workshops: { did: Did; url: string }[] }): DeviceService => ({
  name: 'repair',
  async prepare({ agent }, want) {
    const need = { item: String(want.item ?? ''), work: String(want.work ?? ''), value: Number(want.value) };
    if (!need.item || !need.work || !Number.isSafeInteger(need.value) || need.value < 1) throw new Error('want: { item, work, value }');
    const quoted = await Promise.allSettled(o.workshops.map(w => quoteRepair(agent, w, { ...need, max: Number.MAX_SAFE_INTEGER, arbiters: o.arbiters })));
    const c = quoted.flatMap(r => r.status === 'fulfilled' ? [r.value] : []).sort((a, b) => a.terms.limit.amount - b.terms.limit.amount)[0];
    if (!c) throw new Error(`no workshop gave a quote: ${(quoted[0] as PromiseRejectedResult | undefined)?.reason ?? 'none is set'}`);
    return {
      service: 'repair', seller: c.workshop, amount: c.terms.limit, title: `${need.work}: ${need.item}`,
      details: { workshop: c.workshop, ...need, price_limit: c.terms.limit, inspection_only: c.terms.inspection } as unknown as Json,
      valid_until: Date.parse(c.quote.expires_at), matches: f => factsMatch(need, f),
      async run(onBehalf) { return { agreement: await orderRepair(agent, c, { chain: o.chain, onBehalf }) }; },
    };
  },
  async act({ agent, ask }, agreement, hash) {
    const id = agreement as HashId, { pending, handover } = await fetchActs(agent, id);
    const item = (agent.deals.agreement(id)!.offer.terms as { item?: unknown }).item;
    if (!pending || actHash(pending) !== hash || pending.item !== item) return false;
    if (pending.kind === 'handover') return isCovered(agent, id);
    const fresh = pending.defects.filter(d => !handover?.defects.includes(d));
    return !fresh.length || ask('new damage in the return act', { agreement, new_damage: fresh, done: pending.done ?? null });
  },
  dispute: disputeKit('customer', () => PAYOUT.arbiter),
  start(x, mine) {
    const { agent } = x, raised = new Set<string>();
    watchRepairs(agent, n => {
      if (!mine(n.id)) return;
      const tell = (title: string) => { try { x.context().notice(title, { agreement: n.id }); } catch { /* no owner now */ } };
      if (n.kind === 'estimate') void fetchEstimate(agent, n.id).then(e => decide(agent, n.id, e, true)).catch(e => tell(`the estimate was not accepted: ${(e as Error).message}`));
      else if (n.kind !== 'overcharge' || !raised.has(n.id)) tell(n.reason);     // about a dispute the owner gets a question
    }, async (id, reason) => { await x.context().problem(id, reason); raised.add(id); });
  },
});
