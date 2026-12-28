// The agent's deals: quotes and agreements on the person's behalf. spec: 04. The deal client is shared, from the core.
import { DealClient, parseTime, type Channel, type ChainPaymentTerms as CorePayment, type HashId, type KeyPair } from 'accord-core';
import type { Party, PlanPublic, ShieldedAddress } from '../../accord-chain/src/index.ts';
export type { ProposeInput, ProposeResult } from 'accord-core';

/** Payment in the agreement terms: shielded escrow of the Accord Network (amounts are in the lines, not in the plan). */
export type ChainPaymentTerms = CorePayment<PlanPublic, ShieldedAddress>;

export class AgentDeals extends DealClient<Party> {
  constructor(dir: string, keys: KeyPair, channel: (url: string) => Channel, private readonly net: Party | null = null) { super(dir, keys, channel, net); }
  /** A quote may say until when the payment must be locked (pay_by): later the provider has given the goods up, and the money would only wait for the refund. */
  payable(id: HashId): void {
    if (this.net?.deal(id)) return;                                    // already open: a later line of the plan has its own term there
    for (const q of this.agreement(id)?.offer.quotes ?? []) {
      const by = parseTime((q.terms as { pay_by?: unknown } | null)?.pay_by);
      if (by !== null && Date.now() > by) throw new Error('the time to pay for this deal is over: make a new one');
    }
  }
  override async fund(...a: Parameters<DealClient<Party>['fund']>) { this.payable(a[0]); return super.fund(...a); }
}
