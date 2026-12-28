// The agent's deals: quotes and agreements on the person's behalf. spec: 04. The deal client is shared, from the core.
import { DealClient, type ChainPaymentTerms as CorePayment } from 'accord-core';
import type { Party, PlanPublic, ShieldedAddress } from '../../accord-chain/src/index.ts';
export type { ProposeInput, ProposeResult } from 'accord-core';

/** Payment in the agreement terms: shielded escrow of the Accord Network (amounts are in the lines, not in the plan). */
export type ChainPaymentTerms = CorePayment<PlanPublic, ShieldedAddress>;

export class AgentDeals extends DealClient<Party> {}
