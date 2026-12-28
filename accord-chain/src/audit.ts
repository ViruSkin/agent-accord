// What an audit copy holds and how an auditor checks that the copy is true (spec 11, ADR 0023).
// The network does not see the copy's content but stores the operation's open commitments (cm). Having opened the copy, the auditors recompute
// the commitments from its numbers: a mismatch means the copy is false, and that is provable (the operation is signed, cm is on the network).
import { hashId, type Did, type Json } from 'accord-core';
import { assetField, escrowField, hex, lineCommitment, noteCommitment, taxTermsCm, unhex, type TaxTerms } from './zk.ts';
import type { AuditCopy } from './state.ts';

/** A wallet note in the copy: to whom (the did and key of the note's owner), how much, the note's randomness. */
export interface AuditNote { to: Did; owner: string; value: number; rho: string }
/** An escrow line in the copy: to whom, the most it can be, the payout number, the blinding. */
export interface AuditLine { to: Did; owner: string; cap: number; index: number; blind: string }

/** The content of the copy. by — the did of the owner of the wallet that made the operation (it is not named on the network). */
export type AuditPayload =
  | { v: 0; kind: 'pool'; by: Did; currency: string; pub_in: number; pub_out: number; outs: AuditNote[] }
  | { v: 0; kind: 'lock'; by: Did; owner: string; currency: string; escrow: string; change: { value: number; rho: string }; lines: AuditLine[] }
  /** Line move and spending by power of attorney: from — the line taken, rem — what is left of it in the source deal (a line of the same payout and recipient). */
  | { v: 0; kind: 'move' | 'spend'; by: Did; owner: string; currency: string; escrow: string; from: { escrow: string; cm: string }; rem: AuditLine; lines: AuditLine[] }
  /** Hidden move: escrow null — taken back; change — the note to oneself. */
  | { v: 0; kind: 'moveout'; by: Did; owner: string; currency: string; escrow: string | null; from: { escrow: string; cm: string }; change: { value: number; rho: string }; lines: AuditLine[] }
  | { v: 0; kind: 'claim'; by: Did; currency: string; escrow: string; pay: AuditNote; rest: AuditNote; /** tax to the treasury (ADR 0099) */ tax?: AuditNote; /** what the payout was for (ADR 0135) */ tax_terms?: TaxTerms };

/** The commitments of the operation, computed from the numbers in the copy. */
export function auditCms(p: AuditPayload): string[] {
  const asset = assetField(p.currency);
  const note = (n: AuditNote) => hex(noteCommitment(BigInt(n.value), asset, unhex(n.owner), unhex(n.rho)));
  if (p.kind === 'pool') return p.outs.map(note);
  if (p.kind === 'claim') return [note(p.pay), note(p.rest), ...(p.tax ? [note(p.tax)] : []), ...(p.tax_terms ? [taxTermsCm(p.tax_terms)] : [])];
  const line = (escrow: string, l: AuditLine) => hex(lineCommitment(BigInt(l.cap), asset, escrowField(escrow), l.index, unhex(l.owner), unhex(p.owner), unhex(l.blind)));
  const first = 'rem' in p ? line(p.from.escrow, p.rem) : hex(noteCommitment(BigInt(p.change.value), asset, unhex(p.owner), unhex(p.change.rho)));
  return [first, ...p.lines.map(l => line(p.escrow!, l))];
}
/** What the copy is sealed for: the commitments of its operation, they are open and never repeat. A copy moved to another operation does not open. */
export const auditContext = (cms: string[]): string => hashId({ cms } as unknown as Json);

/** Whether the copy matches the operation on the network: the commitments from its numbers are the same as on the network. Errors say why not. */
export function auditPayloadErrors(copy: AuditCopy, p: AuditPayload): string[] {
  if (p.kind !== 'pool' && p.escrow !== copy.escrow) return ['the copy is for another deal'];
  const cms = auditCms(p);
  // all the operation's commitments, none extra and none missing: a copy without an output or a line is false
  return cms.length === copy.cms.length && cms.every((c, i) => c === copy.cms[i]) ? [] : ['the copy does not match the operation: the commitments are different'];
}
