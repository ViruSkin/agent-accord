// Один человек — один голос о участнике (spec 07 §Голос человека, ADR 0057, 0060). В отзыв кладётся метка nf с
// доказательством по схеме person: «мой паспорт в списке сети» (тот же список, что у анонимного лимита, spec 12),
// nf = H(секрет, область участника). Номера нет — от одного паспорта о данном участнике ровно одна метка; о разных
// участниках метки не связать между собой и с человеком. Корень списка подтверждён доказательством листа состояния.
import { sha256 } from '@noble/hashes/sha2.js';
import { canonicalBytes, utf8, type Did, type Json } from 'accord-core';
import { blockId, commitOk, type BlockHeader as Block, type Commit } from './block.ts';
import { verifyStateProof, type StateProof } from './merkle.ts';
import { fieldOf, hex, personPublic, verifyWith, type PersonInputs } from './zk.ts';

export interface ReviewPerson { proof: string; inputs: PersonInputs; members: { block: Block; commit: Commit; proof: StateProof } }

/** Область метки — от участника (у схемы person своя метка назначения, с метками операций не совпасть). */
export function reviewEpoch(subject: Did): number {
  const h = sha256(utf8(`accord/review-person/v1\n${subject}`));
  return 2 ** 40 + (h[0]! * 2 ** 32 + h[1]! * 2 ** 24 + h[2]! * 2 ** 16 + h[3]! * 2 ** 8 + h[4]!) % 2 ** 40;
}
/**
 * Доказательство привязано к сделке, роли того, о ком отзыв, и роли автора: чужое не переложить в другой отзыв, в том
 * числе в отзыв другой стороны той же сделки о том же участнике.
 */
export const reviewPersonMessage = (o: { agreement: string; subject: Did; role: string; by: string }) =>
  hex(fieldOf(canonicalBytes({ v: 2, kind: 'review-person', agreement: o.agreement, subject: o.subject, role: o.role, by: o.by } as Json)));

/** Проверить метку человека в отзыве. Возвращает метку nf (один человек — одна метка о данном участнике) или ошибку. */
/** validators — доверенные валидаторы той сети, где закрыта сделка отзыва (TrustedChain этой справки). */
export async function verifyReviewPerson(body: { subject: Did; agreement: string; role: string; person?: unknown; author_proof?: { role?: unknown }; closure?: { closure?: { closed_at?: unknown } } }, validators: Did[]): Promise<{ nf: string } | { error: string }> {
  const p = body.person as ReviewPerson | undefined;
  if (!p || typeof p.proof !== 'string' || !p.inputs || !p.members) return { error: 'метки человека нет' };
  const by = body.author_proof?.role, closedAt = body.closure?.closure?.closed_at;
  if (typeof by !== 'string' || typeof closedAt !== 'number') return { error: 'у отзыва нет роли автора или времени закрытия сделки' };
  if (p.inputs.scope !== reviewEpoch(body.subject)) return { error: 'метка не о этом участнике' };
  if (p.inputs.msg !== reviewPersonMessage({ ...body, by })) return { error: 'метка от другого отзыва' };
  const m = p.members;
  if (typeof m.block?.chain !== 'string' || blockId(m.block) !== m.commit?.block || m.commit.height !== m.block.height || !commitOk(m.commit, validators, m.block.chain))
    return { error: 'список участников не подтверждён валидаторами' };
  // список — не старше закрытия сделки: паспорт, отозванный до неё, по прежнему корню голоса не даёт
  if (!(m.block.time >= closedAt)) return { error: 'список участников старше закрытия сделки' };
  if (JSON.stringify(m.proof?.key) !== JSON.stringify(['members']) || !verifyStateProof(m.block.state, m.proof)) return { error: 'доказательство списка не сходится с корнем состояния' };
  const v = m.proof.value as { root?: string; roots?: string[] } | null;
  if (!v || !(v.root === p.inputs.root || v.roots?.includes(p.inputs.root))) return { error: 'корень не из списка участников сети' };
  let pub: string[];
  try { pub = personPublic(p.inputs); } catch { return { error: 'открытые значения метки неверны' }; }
  if (!(await verifyWith('person', p.proof, pub))) return { error: 'доказательство не проходит' };
  return { nf: p.inputs.nf };
}
