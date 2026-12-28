// Parking for a device agent (ADR 0110): a vehicle takes a space itself (profile parking/v0, ADR 0109), passes the gate and checks
// the bill by the tariff. What is locked is the cap of the stay; the rest of it comes back to the owner at the exit.
import { factsMatch, type Did, type HashId, type Json } from 'accord-core';
import { quoteParking, bookParking, confirmMark, watchParking, type ArbiterChoice, type ChainRef } from './park.ts';
import { PAYOUT } from './profile.ts';
import { disputeKit } from '../dispute.ts';
import type { DeviceService } from '../../src/device.ts';

/** want: { stay_ms, lot? } — how long it plans to stay; lots — the parking places it knows. */
export const parkingForDevice = (o: { chain: ChainRef; arbiters: ArbiterChoice; lots: { did: Did; url: string; lot: string }[]; warn_ms?: number }): DeviceService => ({
  name: 'parking',
  async prepare({ agent }, want) {
    const stay_ms = Number(want.stay_ms), lots = o.lots.filter(l => want.lot === undefined || l.lot === want.lot);
    if (!Number.isSafeInteger(stay_ms) || stay_ms < 1) throw new Error('want: { stay_ms, lot? }');
    const quoted = await Promise.allSettled(lots.map(l => quoteParking(agent, l, { lot: l.lot, stay_ms, max: Number.MAX_SAFE_INTEGER, arbiters: o.arbiters })));
    const c = quoted.flatMap(r => r.status === 'fulfilled' ? [r.value] : []).sort((a, b) => a.expected - b.expected)[0];
    if (!c) throw new Error(`no parking gave a quote: ${(quoted[0] as PromiseRejectedResult | undefined)?.reason ?? 'none is known'}`);
    const { lot, tariff, cap } = c.terms, currency = tariff.currency;
    return {
      service: 'parking', seller: c.parking, amount: { amount: cap, currency }, title: `parking: ${lot}`,
      details: { lot, expected: { amount: c.expected, currency }, at_most: { amount: cap, currency } } as unknown as Json,
      valid_until: Date.parse(c.quote.expires_at), matches: f => factsMatch({ lot, stay_ms, expected: c.expected }, f),
      async run(onBehalf) { return { agreement: await bookParking(agent, c, { chain: o.chain, onBehalf }) }; },
    };
  },
  // the gate: the first mark is the entry, the next one is the exit with the bill
  async act({ agent }, agreement, hash) {
    const id = agreement as HashId, inside = agent.party!.deal(id)?.facts.some(f => f.event === 'entered' && f.role === 'parking');
    return confirmMark(agent, id, inside ? 'exit' : 'entry', hash).then(() => true, () => false);
  },
  dispute: disputeKit('driver', () => PAYOUT.arbiter),
  start(x, mine) {
    const raised = new Set<string>();
    watchParking(x.agent, n => {
      if (!mine(n.id) || (n.kind === 'overcharge' && raised.has(n.id))) return;
      try { x.context().notice(n.reason, { agreement: n.id }); } catch { /* no owner now */ }
    }, { warn_ms: o.warn_ms ?? 15 * 60_000, dispute: async (id, reason) => { await x.context().problem(id, reason); raised.add(id); } });
  },
});
