// Transactions of the Accord network: signed operations of participants. ADR 0009
import { canonicalBytes, hashId, signBytes, verifyBytes, isDid, concat, utf8, toB64u, fromB64u, type VerifyBytesOptions, type Did, type HashId, type Json, type KeyPair } from 'accord-core';
import { fieldOf, hex } from './zk.ts';

export const TX_SIG_DOMAIN = 'accord/tx/v0\n';

/** Operation types. None of them has a fee. */
export type TxType =
  | 'keys.rotate'                                     // announce a rotation of one's keys to the network (signed with the new set)
  | 'accredit' | 'unaccredit'                         // the council of accreditors: roles of organizations (node, issuer, verifier…)
  | 'council.change' | 'council.vote' | 'council.withdraw'   // who is in the council and how many votes it needs; a vote for an open decision, a vote taken back (ADR 0177)
  | 'passport.bind' | 'passport.revoke' | 'passport.enroll'               // the holder binds a passport; the verifier revokes it
  | 'reserve.attest'                                  // a verifier attests an issuer's reserve
  | 'issue' | 'redeem' | 'redeem.paid' | 'clearing.settle'
  | 'issuer.succession' | 'issuer.assume'             // the council appoints an issuer's successor; the successor assumes the position (ADR 0068)
  | 'transfer'
  | 'document.use'                                    // use of a holder document by tag (ADR 0014)
  | 'document.register' | 'document.transfer'         // transferable document: issue and transfer (ADR 0016)
  | 'document.revoke'                                 // revocation of a document by its signer (ADR 0039)
  | 'escrow.open' | 'escrow.fact' | 'escrow.deposit'
  | 'stake.lock' | 'stake.resolve' | 'stake.add' | 'stake.promise' | 'stake.accuse' | 'stake.answer' | 'stake.vote'
  | 'validator.equivocation'                          // anyone: a proof of a validator's equivocation
  | 'review.ticket'                                   // a party to a closed deal: a hidden review ticket (ADR 0064)
  | 'group.open' | 'group.join'                       // threshold group: the organizer opens it and admits deals (ADR 0088)
  | 'group.sum'                                       // group by amount: a proof that "contributions are not below the target" (ADR 0089)
  | 'fact.post'                                       // a common fact that many deals refer to (ADR 0112)
  | 'shield.mint' | 'shield.deposit' | 'shield.transfer' | 'shield.withdraw' | 'shield.redeem'
  | 'shield.escrow.open' | 'shield.escrow.deposit' | 'shield.escrow.fact' | 'shield.escrow.claim' | 'shield.escrow.move' | 'shield.escrow.spend' | 'shield.move.out'
  | 'purse.motion' | 'purse.vote'   // the members' assembly decides by weights (ADR 0130)
  | 'will.open' | 'will.change' | 'will.alive' | 'will.due' | 'will.hand' | 'will.take'   // inheritance (ADR 0133)
  | 'purse.open' | 'purse.change'                     // joint purse: members, rules and their change by votes (ADR 0127)
  | 'tax.rate'    // a jurisdiction's tax rate for a currency (ADR 0099)
  | 'vote.open' | 'vote.cast' | 'vote.reveal';   // secret ballot (ADR 0100)   // shielded wallets

export interface UnsignedTx {
  v: 0;
  chain: string;
  from: Did;
  type: TxType;
  body: Json;
  /** When it was signed. Valid for tx_ttl_ms by the network clock; a repeat of the same operation is rejected. */
  at: number;
}
export interface Tx extends UnsignedTx { sig: string }

const FIELDS = ['v', 'chain', 'from', 'type', 'body', 'at'] as const;
const bytes = (t: UnsignedTx) => concat(utf8(TX_SIG_DOMAIN), canonicalBytes(Object.fromEntries(FIELDS.map(k => [k, t[k]]))));

export function signTx(keys: KeyPair, input: { chain: string; type: TxType; body: Json; at?: number }): Tx {
  const u: UnsignedTx = { v: 0, chain: input.chain, from: keys.did, type: input.type, body: input.body, at: input.at ?? Date.now() };
  return { ...u, sig: toB64u(signBytes(keys, bytes(u))) };
}

/** The largest operation: with the proofs, encrypted notes and audit copies of several jurisdictions. */
export const MAX_TX_BYTES = 512 * 1024;
export const txId = (t: Tx): HashId => hashId(t);

/** The operation's hash without the limit proof — the limit proof (body.rl) is bound to it. */
export function rateMessage(t: UnsignedTx): Uint8Array {
  const { rl: _rl, ...body } = (t.body ?? {}) as Record<string, Json>;
  return canonicalBytes({ chain: t.chain, from: t.from, type: t.type, at: t.at, body });
}

/**
 * What a shielded operation's proof is bound to (the public input binding, spec 12 §Proof binding): the network,
 * the sender, the type and the whole body except the proofs themselves. The node computes it itself, the operation has no such field: someone else's proof
 * cannot be sent under another name or with other encrypted notes (ADR 0105).
 */
export function proofBinding(t: Pick<UnsignedTx, 'chain' | 'from' | 'type' | 'body'>): string {
  const { rl: _rl, proof: _p, ...body } = (t.body ?? {}) as Record<string, Json>;
  return hex(fieldOf(concat(utf8('accord/proof-binding/v1\n'), canonicalBytes({ chain: t.chain, from: t.from, type: t.type, body }))));
}

/**
 * Checks the form and signature. history — the sender's key rotations recorded in the network state (keyHistoryOf): with it
 * a signature by a set rotated out earlier is rejected by all nodes alike (spec 12 §Key rotation).
 */
export function txErrors(raw: unknown, chain: string, history?: VerifyBytesOptions['history']): string[] {
  const t = raw as Tx;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ['tx: an object'];
  for (const k of Object.keys(t)) if (![...FIELDS, 'sig'].includes(k as never)) return [`tx: extra field ${k}`];
  if (t.v !== 0) return ['tx.v'];
  if (t.chain !== chain) return ['tx: another network'];
  if (!isDid(t.from)) return ['tx.from: did'];
  if (typeof t.type !== 'string' || !Number.isSafeInteger(t.at)) return ['tx: type, at'];
  if (t.body === undefined) return ['tx.body'];
  let sig: Uint8Array;
  try { sig = fromB64u(t.sig); } catch { return ['tx.sig']; }
  try { if (!verifyBytes(t.from, sig, bytes(t), { live: true, ...(history ? { history } : {}) })) return ['tx: the signature does not match']; } catch { return ['tx: signature'] }
  return [];
}
