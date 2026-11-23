// Клиент леджера (сети расчётов AOX): баланс, эскроу, факты. spec: 05
import { request } from './http.ts';
import { createEnvelope, type Channel } from './envelope.ts';
import type { Did, KeyPair } from './identity.ts';
import type { HashId, Json } from './canonical.ts';
import type { Agreement } from './agreement.ts';
import type { Fact } from './fulfillment.ts';

export const MT_LEDGER_TRANSFER = 'ledger.transfer';
export const MT_LEDGER_ESCROW_OPEN = 'ledger.escrow.open';
export const MT_LEDGER_FACT = 'ledger.fact';
export const MT_LEDGER_ESCROW_DEPOSIT = 'ledger.escrow.deposit';
export const MT_LEDGER_ACCOUNT = 'ledger.account';
export const MT_LEDGER_ESCROW = 'ledger.escrow';

export type EscrowState = 'locked' | 'settled' | 'refunded';

export interface EscrowView {
  id: HashId;
  state: EscrowState;
  currency: string;
  locked: number;
  funded_at: string;
  payouts: { role: string; to: Did; cap: number; paid: number | null; paid_at: string | null; cancelled: boolean }[];
  /** Залоги сторон в сделке. */
  deposits: { role: string; party: Did; amount: number; at: string; returned: number | null }[];
  refunded: number;
  facts: { event: string; role: string; party: Did; received_at: string; data: Json }[];
}

const call = async (ch: Channel, keys: KeyPair, ledger: Did, type: string, body: Json, expect: string) =>
  (await request(ch, keys, createEnvelope(keys, { to: ledger, type, body }), expect)).body;

export const ledgerTransfer = async (ch: Channel, keys: KeyPair, ledger: Did, to: Did, amount: number, currency: string) =>
  (await call(ch, keys, ledger, MT_LEDGER_TRANSFER, { to, amount, currency }, MT_LEDGER_ACCOUNT)) as unknown as { did: Did; balances: Record<string, number> };

/** Заблокировать средства по соглашению (делает плательщик). */
export const openEscrow = async (ch: Channel, keys: KeyPair, ledger: Did, agreement: Agreement) =>
  (await call(ch, keys, ledger, MT_LEDGER_ESCROW_OPEN, { agreement } as unknown as Json, MT_LEDGER_ESCROW)) as unknown as EscrowView;

/** Внести залог в сделку (например, плату арбитру при открытии спора). */
export const depositToEscrow = async (ch: Channel, keys: KeyPair, ledger: Did, agreement: HashId, amount: number, role?: string) =>
  (await call(ch, keys, ledger, MT_LEDGER_ESCROW_DEPOSIT, { agreement, amount, ...(role ? { role } : {}) }, MT_LEDGER_ESCROW)) as unknown as EscrowView;

/** Сообщить леджеру факт исполнения. */
export const submitFact = async (ch: Channel, keys: KeyPair, ledger: Did, fact: Fact) =>
  (await call(ch, keys, ledger, MT_LEDGER_FACT, { fact } as unknown as Json, MT_LEDGER_ESCROW)) as unknown as EscrowView;


// ---------- рассылка изменений ----------
import { subscribeStream, type StreamSubscription } from './ws.ts';
import type { Envelope } from './envelope.ts';

export const MT_LEDGER_SUBSCRIBE = 'ledger.subscribe';
export const MT_LEDGER_UPDATE = 'ledger.update';

/** Что изменилось: блокировка, новый факт, выплата, возврат. snapshot — текущее состояние при подписке. */
export type EscrowChange =
  | { kind: 'snapshot' }
  | { kind: 'opened' }
  | { kind: 'fact'; fact: Fact }
  | { kind: 'payout'; role: string; to: Did; amount: number }
  | { kind: 'refund'; amount: number }
  | { kind: 'deposit'; role: string; amount: number }
  | { kind: 'deposit_returned'; role: string; amount: number }
  | { kind: 'cancelled'; role: string }
  | { kind: 'closed'; state: EscrowState };

export interface EscrowUpdate { escrow: EscrowView; change: EscrowChange }

export interface AccountUpdate { did: Did; balances: Record<string, number> }

/**
 * Подписаться на леджер: свой счёт и все эскроу, где мы — сторона. Сначала приходят снимки
 * (баланс и каждая сделка, kind = "snapshot"), затем каждое изменение в момент, когда оно произошло.
 */
export function watchLedger(ledgerUrl: string, keys: KeyPair, ledger: Did, on: { escrow?: (u: EscrowUpdate) => void; account?: (a: AccountUpdate) => void },
  opts: { onError?: (e: Error) => void; onClose?: () => void } = {}): StreamSubscription {
  return subscribeStream(ledgerUrl, keys, ledger, MT_LEDGER_SUBSCRIBE, null, {
    onEvent: (env: Envelope) => {
      if (env.type === MT_LEDGER_UPDATE) on.escrow?.(env.body as unknown as EscrowUpdate);
      if (env.type === MT_LEDGER_ACCOUNT) on.account?.(env.body as unknown as AccountUpdate);
    },
    ...opts,
  });
}

/** Только изменения эскроу. */
export const watchEscrows = (ledgerUrl: string, keys: KeyPair, ledger: Did, onUpdate: (u: EscrowUpdate) => void, opts: { onError?: (e: Error) => void; onClose?: () => void } = {}) =>
  watchLedger(ledgerUrl, keys, ledger, { escrow: onUpdate }, opts);
