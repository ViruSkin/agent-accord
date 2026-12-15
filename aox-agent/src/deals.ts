// Сделки агента: котировки и соглашения от имени человека. spec: 04. Клиент сделок — общий, из ядра.
import { DealClient, type ChainPaymentTerms as CorePayment } from 'aox-core';
import type { Party, PlanPublic, ShieldedAddress } from '../../aox-chain/src/index.ts';
export type { ProposeInput, ProposeResult } from 'aox-core';

/** Оплата в условиях соглашения: закрытое эскроу сети AOX (суммы — в строках, не в плане). */
export type ChainPaymentTerms = CorePayment<PlanPublic, ShieldedAddress>;

export class AgentDeals extends DealClient<Party> {}
