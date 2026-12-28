// Node deals: quotes, offers, agreements — the shared core mechanism (ProviderDeals, spec 04).
import { ProviderDeals, type DealBehavior as CoreBehavior } from 'accord-core';
import type { DealEvent } from '../../accord-chain/src/index.ts';

/** Behavior of a specific node (shop, carrier…); deal events come from the Accord network. */
export type DealBehavior = CoreBehavior<DealEvent>;
export { ProviderDeals as Deals };
export type { DealStatus, StoredDeal } from 'accord-core';
