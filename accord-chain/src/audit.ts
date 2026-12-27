// Что лежит в копии для аудита и как орган проверяет, что копия — правда (spec 11, ADR 0023).
// Сеть не видит содержимого копии, но хранит открытые обязательства операции (cm). Открыв копию, органы пересчитывают
// обязательства из её чисел: не сошлось — копия ложная, и это доказуемо (операция подписана, cm в сети).
import type { Did } from 'accord-core';
import { assetField, escrowField, hex, lineCommitment, noteCommitment, unhex } from './zk.ts';
import type { AuditCopy } from './state.ts';

/** Запись кошелька в копии: кому (did и ключ владельца записи), сколько, случайность записи. */
export interface AuditNote { to: Did; owner: string; value: number; rho: string }
/** Строка эскроу в копии: кому, сколько самое большее, номер выплаты, ослепление. */
export interface AuditLine { to: Did; owner: string; cap: number; index: number; blind: string }

/** Содержимое копии. by — did владельца кошелька, сделавшего операцию (в сети он не назван). */
export type AuditPayload =
  | { v: 0; kind: 'pool'; by: Did; currency: string; pub_in: number; pub_out: number; outs: AuditNote[] }
  | { v: 0; kind: 'lock'; by: Did; owner: string; currency: string; escrow: string; change: { value: number; rho: string }; lines: AuditLine[] }
  | { v: 0; kind: 'claim'; by: Did; currency: string; escrow: string; pay: AuditNote; rest: AuditNote; /** налог казне (ADR 0099) */ tax?: AuditNote };

/** Сходится ли копия с операцией в сети: обязательства из её чисел — те же, что в сети. Ошибки — почему нет. */
export function auditPayloadErrors(copy: AuditCopy, p: AuditPayload): string[] {
  const asset = assetField(p.currency);
  const note = (n: AuditNote) => hex(noteCommitment(BigInt(n.value), asset, unhex(n.owner), unhex(n.rho)));
  let cms: string[];
  if (p.kind === 'pool') cms = p.outs.map(note);
  else if (p.kind === 'claim') { if (p.escrow !== copy.escrow) return ['копия о другой сделке']; cms = [note(p.pay), note(p.rest), ...(p.tax ? [note(p.tax)] : [])]; }
  else {
    if (p.escrow !== copy.escrow) return ['копия о другой сделке'];
    const esc = escrowField(p.escrow);
    cms = [hex(noteCommitment(BigInt(p.change.value), asset, unhex(p.owner), unhex(p.change.rho))),
      ...p.lines.map(l => hex(lineCommitment(BigInt(l.cap), asset, esc, l.index, unhex(l.owner), unhex(p.owner), unhex(l.blind))))];
  }
  // все обязательства операции, ни одного лишнего и ни одного пропущенного: копия без выхода или строки — ложная
  return cms.length === copy.cms.length && cms.every((c, i) => c === copy.cms[i]) ? [] : ['копия не сходится с операцией: обязательства другие'];
}
