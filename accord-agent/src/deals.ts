// Сделки агента: котировки и соглашения от имени человека. spec: 04. Клиент сделок — общий, из ядра.
import { DealClient, type ChainPaymentTerms as CorePayment } from 'accord-core';
import type { Party, PlanPublic, ShieldedAddress } from '../../accord-chain/src/index.ts';
export type { ProposeInput, ProposeResult } from 'accord-core';

/** Оплата в условиях соглашения: закрытое эскроу сети Accord (суммы — в строках, не в плане). */
export type ChainPaymentTerms = CorePayment<PlanPublic, ShieldedAddress>;

export class AgentDeals extends DealClient<Party> {}
