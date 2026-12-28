// A dispute over a deal run by a device agent (ADR 0110): the payout is stopped by a fact, the arbiter's fee is put up from the
// allowance the owner opened for it, the statement goes to the arbiter. The same for every example with an arbiter in the deal.
import { arbiterQuoteFee, openDispute, HttpChannel, type HashId, type Offer } from 'accord-core';
import type { ShieldedAddress } from '../../accord-chain/src/index.ts';
import type { Agent } from '../src/index.ts';
import type { DeviceDispute } from '../src/device.ts';

/** role — ours in the deal; payout — the number of the arbiter's payout in its plan. */
export function disputeKit(role: string, payout: (o: Offer) => number): DeviceDispute {
  const caseOf = (agent: Agent, agreement: string) => {
    const offer = agent.deals.agreement(agreement as HashId)?.offer, arbiter = offer?.roles.arbiter, quote = offer?.quotes.find(q => q.issuer === arbiter);
    if (!offer || !arbiter || !quote) return null;
    const t = offer.terms as unknown as { arbiter_url: string; payment: { currency: string; pay_to: Record<string, ShieldedAddress> } };
    return { offer, arbiter, url: t.arbiter_url, to: t.payment.pay_to.arbiter!, fee: { amount: arbiterQuoteFee(quote), currency: t.payment.currency } };
  };
  return {
    fee: (agent, id) => caseOf(agent, id)?.fee ?? null,
    async stop(agent, id, reason) {
      if (agent.party!.deal(id)?.facts.some(f => f.event === 'disputed' && f.role === role)) return;
      const f = await agent.deals.fact(id as HashId, 'disputed', { reason });
      if (!f.ok) throw new Error(f.error ?? 'the network did not accept the dispute');
    },
    async open(agent, id, reason, allowance) {
      const c = caseOf(agent, id)!;
      const d = await agent.payFromAllowance(allowance, id as HashId, [{ payout: payout(c.offer), cap: c.fee.amount, to: c.to }], role);
      if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
      await openDispute(new HttpChannel(c.url), agent.keys, c.arbiter, id as HashId, reason);
    },
  };
}
