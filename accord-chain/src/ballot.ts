// Votes given to somebody else and votes by securities (spec 12 §Secret ballot, ADR 0166).
import { canonicalString, concat, fromB64u, isDid, signBytes, toB64u, utf8, verifyBytes, type Did, type Json, type KeyPair } from 'accord-core';
import { assetField, condCommitment, hex, unhex, escrowField, isFieldHex, type PersonInputs } from './zk.ts';
import type { PEscrow, PlanPublic } from './state.ts';

/** The role of whoever locks securities for a vote. */
export const HOLDER_ROLE = 'holder';
/** Securities stand still until the end of the ballot and come back by themselves: so one security votes once, whoever it is sold to later. */
export const votePlan = (close_at: number): PlanPublic => ({ payer: HOLDER_ROLE, payouts: [{ to: HOLDER_ROLE, release: { time: { at: close_at } } }], refund_all: { time: { at: close_at } } });

/** The right to one vote, given to a one-time key: of a person (their tag) or of locked securities. Whoever gives it may still vote themselves: their own vote takes the place of this one. */
export type VoteProxy = { v: 0; ballot: string; to: Did } & ({ proof: string; inputs: PersonInputs } | { deal: string; min: number; salt: string; sig: string });
const PROXY = utf8('accord/vote-proxy/v1\n');
const bytes = (ballot: string, to: Did) => concat(PROXY, utf8(`${ballot}\n${to}`));
export const signShareProxy = (k: KeyPair, ballot: string, to: Did): string => toB64u(signBytes(k, bytes(ballot, to)));
export const shareProxyOk = (holder: Did, ballot: string, to: Did, sig: unknown, history: Parameters<typeof verifyBytes>[3]['history']): boolean => { try { return typeof sig === 'string' && isDid(to) && verifyBytes(holder, fromB64u(sig), bytes(ballot, to), { live: true, ...(history ? { history } : {}) }); } catch { return false; } };

/** The mark of a vote by securities: one per deal that locks them. */
export const shareTag = (deal: string): string => hex(escrowField(deal));
/** Why this deal gives no vote in the ballot; null — it gives `min` of them. */
export function shareVoteError(e: PEscrow | undefined, ballot: { asset?: string; close_at: number }, b: { min?: unknown; salt?: unknown }): string | null {
  if (!e || e.state !== 'locked') return 'there is no such deal with locked securities';
  if (canonicalString(e.plan as unknown as Json) !== canonicalString(votePlan(ballot.close_at) as unknown as Json)) return 'the deal must hold the securities until the end of this very ballot';
  if (!Number.isSafeInteger(b.min) || (b.min as number) < 1 || !isFieldHex(b.salt)) return '{ deal, min, salt }';
  if (e.lock_cond !== hex(condCommitment(BigInt(b.min as number), assetField(ballot.asset!), unhex(b.salt)))) return 'the deal does not hold so many of these securities';
  return null;
}
