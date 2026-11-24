// Транзакции сети AOX: подписанные операции участников. ADR 0009
import { canonicalBytes, hashId, signBytes, verifyBytes, isDid, concat, utf8, toB64u, fromB64u, type Did, type HashId, type Json, type KeyPair } from 'aox-core';

export const TX_SIG_DOMAIN = 'aox/tx/v0\n';

/** Виды операций. Комиссий нет ни у одной. */
export type TxType =
  | 'accredit' | 'unaccredit'                         // аккредитор: роли организаций (узел, эмитент, верификатор…)
  | 'passport.bind' | 'passport.revoke'               // владелец привязывает паспорт; верификатор отзывает
  | 'reserve.attest'                                  // верификатор подтверждает резерв эмитента
  | 'issue' | 'redeem' | 'redeem.paid' | 'clearing.settle'
  | 'transfer'
  | 'escrow.open' | 'escrow.fact' | 'escrow.deposit'
  | 'stake.lock' | 'stake.resolve'
  | 'shield.mint' | 'shield.deposit' | 'shield.transfer' | 'shield.withdraw' | 'shield.redeem'
  | 'shield.escrow.open' | 'shield.escrow.deposit' | 'shield.escrow.fact' | 'shield.escrow.claim';   // закрытые кошельки

export interface UnsignedTx {
  v: 0;
  chain: string;
  from: Did;
  type: TxType;
  body: Json;
  /** Когда подписана. Действует tx_ttl_ms по часам сети; повтор той же операции отвергается. */
  at: number;
}
export interface Tx extends UnsignedTx { sig: string }

const FIELDS = ['v', 'chain', 'from', 'type', 'body', 'at'] as const;
const bytes = (t: UnsignedTx) => concat(utf8(TX_SIG_DOMAIN), canonicalBytes(Object.fromEntries(FIELDS.map(k => [k, t[k]]))));

export function signTx(keys: KeyPair, input: { chain: string; type: TxType; body: Json; at?: number }): Tx {
  const u: UnsignedTx = { v: 0, chain: input.chain, from: keys.did, type: input.type, body: input.body, at: input.at ?? Date.now() };
  return { ...u, sig: toB64u(signBytes(keys.secretKey, bytes(u))) };
}

export const txId = (t: Tx): HashId => hashId(t);

/** Проверка формы и подписи (без состояния сети). */
export function txErrors(raw: unknown, chain: string): string[] {
  const t = raw as Tx;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ['tx: объект'];
  for (const k of Object.keys(t)) if (![...FIELDS, 'sig'].includes(k as never)) return [`tx: лишнее поле ${k}`];
  if (t.v !== 0) return ['tx.v'];
  if (t.chain !== chain) return ['tx: другая сеть'];
  if (!isDid(t.from)) return ['tx.from: did'];
  if (typeof t.type !== 'string' || !Number.isSafeInteger(t.at)) return ['tx: type, at'];
  if (t.body === undefined) return ['tx.body'];
  let sig: Uint8Array;
  try { sig = fromB64u(t.sig); } catch { return ['tx.sig']; }
  try { if (sig.length !== 64 || !verifyBytes(t.from, sig, bytes(t))) return ['tx: подпись не сходится']; } catch { return ['tx: подпись'] }
  return [];
}
