// The agent's deals: quotes and agreements on the person's behalf. spec: 04. The deal client is shared, from the core.
import { DealClient, parseTime, type Agreement, type Channel, type ChainPaymentTerms as CorePayment, type HashId, type KeyPair } from 'accord-core';
import type { Party, PlanPublic, ShieldedAddress } from '../../accord-chain/src/index.ts';
export type { ProposeInput, ProposeResult } from 'accord-core';

/** Payment in the agreement terms: shielded escrow of the Accord Network (amounts are in the lines, not in the plan). */
export type ChainPaymentTerms = CorePayment<PlanPublic, ShieldedAddress>;

export class AgentDeals extends DealClient<Party> {
  /** An open deal a representative has made for us, and our role in it (ADR 0152): we act in it ourselves. */
  forUs: (id: HashId) => { agreement: Agreement; role: string } | null = () => null;
  private ours(id: HashId, role?: string): { role: string; net: Party; currency: string } | null {
    const d = this.agreement(id) ? null : this.forUs(id);
    if (!d) return null;
    if (role !== undefined && role !== d.role) throw new Error(`our role in this deal: ${d.role}`);
    if (!this.net) throw new Error('no connection to the Accord Network');
    return { role: d.role, net: this.net, currency: (d.agreement.offer.terms as unknown as { payment: { currency: string } }).payment.currency };
  }
  override async fact(...a: Parameters<DealClient<Party>['fact']>) {
    const d = this.ours(a[0], a[3]);
    return d ? d.net.fact(a[0], d.role, a[1], a[2] ?? {}, a[4] ?? {}) : super.fact(...a);
  }
  override async deposit(...a: Parameters<DealClient<Party>['deposit']>) {
    const d = this.ours(a[0], a[2]);
    return d ? d.net.deposit(a[0], d.role, d.currency, a[1]) : super.deposit(...a);
  }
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
