// Транзакции сети Accord: подписанные операции участников. ADR 0009
import { canonicalBytes, hashId, signBytes, verifyBytes, isDid, concat, utf8, toB64u, fromB64u, type VerifyBytesOptions, type Did, type HashId, type Json, type KeyPair } from 'accord-core';
import { fieldOf, hex } from './zk.ts';

export const TX_SIG_DOMAIN = 'accord/tx/v0\n';

/** Виды операций. Комиссий нет ни у одной. */
export type TxType =
  | 'keys.rotate'                                     // объявить сети смену своих ключей (подписана новым набором)
  | 'accredit' | 'unaccredit'                         // аккредитор: роли организаций (узел, эмитент, верификатор…)
  | 'passport.bind' | 'passport.revoke' | 'passport.enroll'               // владелец привязывает паспорт; верификатор отзывает
  | 'reserve.attest'                                  // верификатор подтверждает резерв эмитента
  | 'issue' | 'redeem' | 'redeem.paid' | 'clearing.settle'
  | 'issuer.succession' | 'issuer.assume'             // аккредитор назначает правопреемника эмитента; тот принимает (ADR 0068)
  | 'transfer'
  | 'document.use'                                    // погашение документа у владельца по метке (ADR 0014)
  | 'document.register' | 'document.transfer'         // передаваемый документ: выдача и передача (ADR 0016)
  | 'document.revoke'                                 // отзыв документа подписавшим его (ADR 0039)
  | 'escrow.open' | 'escrow.fact' | 'escrow.deposit'
  | 'stake.lock' | 'stake.resolve'
  | 'validator.equivocation'                          // кто угодно: доказательство двойного голоса валидатора
  | 'review.ticket'                                   // сторона закрытой сделки: билет скрытого отзыва (ADR 0064)
  | 'group.open' | 'group.join'                       // группа с порогом: организатор открывает и допускает сделки (ADR 0088)
  | 'group.sum'                                       // группа по сумме: доказательство «взносы не меньше цели» (ADR 0089)
  | 'shield.mint' | 'shield.deposit' | 'shield.transfer' | 'shield.withdraw' | 'shield.redeem'
  | 'shield.escrow.open' | 'shield.escrow.deposit' | 'shield.escrow.fact' | 'shield.escrow.claim' | 'shield.escrow.move' | 'shield.escrow.spend' | 'shield.move.out'
  | 'tax.rate'    // налоговая ставка юрисдикции по валюте (ADR 0099)
  | 'vote.open' | 'vote.cast';   // тайное голосование (ADR 0100)   // закрытые кошельки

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
  return { ...u, sig: toB64u(signBytes(keys, bytes(u))) };
}

export const txId = (t: Tx): HashId => hashId(t);

/** Хеш операции без доказательства лимита — к нему привязано доказательство лимита (body.rl). */
export function rateMessage(t: UnsignedTx): Uint8Array {
  const { rl: _rl, ...body } = (t.body ?? {}) as Record<string, Json>;
  return canonicalBytes({ chain: t.chain, from: t.from, type: t.type, at: t.at, body });
}

/**
 * К чему привязано доказательство закрытой операции (открытый вход binding, spec 12 §Привязка доказательства): сеть,
 * отправитель, вид и всё тело, кроме самих доказательств. Узел считает это сам, в операции поля нет: чужое доказательство
 * не отправить от другого имени и с другими зашифрованными записями (ADR 0105).
 */
export function proofBinding(t: Pick<UnsignedTx, 'chain' | 'from' | 'type' | 'body'>): string {
  const { rl: _rl, proof: _p, ...body } = (t.body ?? {}) as Record<string, Json>;
  return hex(fieldOf(concat(utf8('accord/proof-binding/v1\n'), canonicalBytes({ chain: t.chain, from: t.from, type: t.type, body }))));
}

/**
 * Проверка формы и подписи. history — смены ключей отправителя, записанные в состоянии сети (keyHistoryOf): с ним
 * подпись набором, сменённым до этого, не принимается у всех узлов одинаково (spec 12 §Смена ключей).
 */
export function txErrors(raw: unknown, chain: string, history?: VerifyBytesOptions['history']): string[] {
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
  try { if (!verifyBytes(t.from, sig, bytes(t), { at: new Date(t.at).toISOString(), ...(history ? { history, live: true } : {}) })) return ['tx: подпись не сходится']; } catch { return ['tx: подпись'] }
  return [];
}
