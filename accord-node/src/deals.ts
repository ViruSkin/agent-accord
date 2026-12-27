// Сделки узла: котировки, предложения, соглашения — общий механизм ядра (ProviderDeals, spec 04).
import { ProviderDeals, type DealBehavior as CoreBehavior } from 'accord-core';
import type { DealEvent } from '../../accord-chain/src/index.ts';

/** Поведение конкретного узла (магазина, службы доставки…); события сделок — от сети Accord. */
export type DealBehavior = CoreBehavior<DealEvent>;
export { ProviderDeals as Deals };
export type { DealStatus, StoredDeal } from 'accord-core';
