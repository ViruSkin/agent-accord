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
  /** Справка о закрытии (после закрытия). */
  closure: Closure | null;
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
  | { kind: 'closed'; state: EscrowState; closure?: Closure };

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

// ---------- справка о закрытии сделки ----------
import { canonicalBytes } from './canonical.ts';
import { isDid, signBytes, verifyBytes } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';

export const CLOSURE_SIG_DOMAIN = 'aox/closure/v0\n';

/**
 * Справка леджера о закрытой сделке: кто в каких ролях, чем закончилось. Без цен и условий.
 * shares — доля максимума, полученная ролью (в сотых долях процента: 10000 = полностью, 0 = ничего).
 */
export interface UnsignedClosure {
  v: 0;
  ledger: Did;
  agreement: HashId;
  roles: Record<string, Did>;
  state: 'settled' | 'refunded';
  disputed: boolean;
  ruled: boolean;
  settled_by_agreement: boolean;
  shares: Record<string, number>;
  closed_at: string;
}
export interface Closure extends UnsignedClosure { sig: string }

const CLOSURE_FIELDS = ['v', 'ledger', 'agreement', 'roles', 'state', 'disputed', 'ruled', 'settled_by_agreement', 'shares', 'closed_at'] as const;
const closureBytes = (c: UnsignedClosure) => concat(utf8(CLOSURE_SIG_DOMAIN), canonicalBytes(Object.fromEntries(CLOSURE_FIELDS.map(k => [k, c[k]]))));

export function signClosure(keys: KeyPair, c: Omit<UnsignedClosure, 'v' | 'ledger'>): Closure {
  const u: UnsignedClosure = { v: 0, ledger: keys.did, ...c };
  return { ...u, sig: toB64u(signBytes(keys.secretKey, closureBytes(u))) };
}

/** Проверка справки: подпись леджера и (если задан) что леджер из доверенных. */
export function verifyClosure(raw: unknown, trustedLedgers?: Did[]): { ok: true; closure: Closure } | { ok: false; errors: string[] } {
  const c = raw as Closure;
  if (typeof raw !== 'object' || raw === null || c.v !== 0 || !isDid(c.ledger) || typeof c.agreement !== 'string' || typeof c.roles !== 'object') return { ok: false, errors: ['справка: неверный формат'] };
  for (const k of Object.keys(c)) if (![...CLOSURE_FIELDS, 'sig'].includes(k as never)) return { ok: false, errors: [`справка: лишнее поле ${k}`] };
  let sig: Uint8Array;
  try { sig = fromB64u(c.sig); } catch { return { ok: false, errors: ['справка: sig'] }; }
  if (sig.length !== 64 || !verifyBytes(c.ledger, sig, closureBytes(c))) return { ok: false, errors: ['справка: подпись леджера не сходится'] };
  if (trustedLedgers && !trustedLedgers.includes(c.ledger)) return { ok: false, errors: ['справка: леджер не из доверенных'] };
  return { ok: true, closure: c };
}

// ---------- депозиты-гарантии вне сделок (например, депозит арбитра у аккредитора) ----------
export const MT_LEDGER_STAKE = 'ledger.stake';
export const MT_LEDGER_STAKE_RESOLVE = 'ledger.stake.resolve';
export const MT_LEDGER_STAKE_RECEIPT = 'ledger.stake.receipt';
export const STAKE_SIG_DOMAIN = 'aox/stake/v0\n';

/** Расписка леджера: участник заблокировал депозит в пользу получателя. Распорядиться им может только получатель. */
export interface UnsignedStake { v: 0; ledger: Did; id: string; party: Did; beneficiary: Did; amount: number; currency: string; purpose: string; at: string; state: 'locked' | 'released' | 'slashed' }
export interface StakeReceipt extends UnsignedStake { sig: string }
const STAKE_FIELDS = ['v', 'ledger', 'id', 'party', 'beneficiary', 'amount', 'currency', 'purpose', 'at', 'state'] as const;
const stakeBytes = (s: UnsignedStake) => concat(utf8(STAKE_SIG_DOMAIN), canonicalBytes(Object.fromEntries(STAKE_FIELDS.map(k => [k, s[k]]))));

export function signStake(keys: KeyPair, s: Omit<UnsignedStake, 'v' | 'ledger'>): StakeReceipt {
  const u: UnsignedStake = { v: 0, ledger: keys.did, ...s };
  return { ...u, sig: toB64u(signBytes(keys.secretKey, stakeBytes(u))) };
}
export function verifyStake(raw: unknown, trustedLedgers?: Did[]): { ok: true; stake: StakeReceipt } | { ok: false; errors: string[] } {
  const s = raw as StakeReceipt;
  if (typeof raw !== 'object' || raw === null || s.v !== 0 || !isDid(s.ledger) || !isDid(s.party) || !isDid(s.beneficiary)) return { ok: false, errors: ['расписка: формат'] };
  let sig: Uint8Array;
  try { sig = fromB64u(s.sig); } catch { return { ok: false, errors: ['расписка: sig'] }; }
  if (sig.length !== 64 || !verifyBytes(s.ledger, sig, stakeBytes(s))) return { ok: false, errors: ['расписка: подпись леджера не сходится'] };
  if (trustedLedgers && !trustedLedgers.includes(s.ledger)) return { ok: false, errors: ['расписка: леджер не из доверенных'] };
  return { ok: true, stake: s };
}

/** Заблокировать депозит в пользу получателя. Ответ — подписанная расписка. */
export const lockStake = async (ch: Channel, keys: KeyPair, ledger: Did, input: { beneficiary: Did; amount: number; currency: string; purpose: string }) =>
  ((await call(ch, keys, ledger, MT_LEDGER_STAKE, input as unknown as Json, MT_LEDGER_STAKE_RECEIPT)) as unknown as { receipt: StakeReceipt }).receipt;

/** Получатель распоряжается депозитом: вернуть владельцу или изъять себе. */
export const resolveStake = async (ch: Channel, keys: KeyPair, ledger: Did, id: string, action: 'release' | 'slash') =>
  ((await call(ch, keys, ledger, MT_LEDGER_STAKE_RESOLVE, { id, action }, MT_LEDGER_STAKE_RECEIPT)) as unknown as { receipt: StakeReceipt }).receipt;
