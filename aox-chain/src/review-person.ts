// Один человек — один голос о участнике (spec 07 §Голос человека, ADR 0057). В отзыв кладётся метка nf с
// доказательством по схеме ratelimit (анонимный лимит, spec 12): «мой паспорт в списке сети», nf = H(секрет, E(участник), k).
// От одного паспорта о данном участнике — одна метка (не больше квоты паспорта, если k подбирать); о разных
// участниках метки не связать между собой и с человеком. Корень списка подтверждён доказательством листа состояния.
import { sha256 } from '@noble/hashes/sha2.js';
import { canonicalBytes, utf8, type Did, type Json } from 'aox-core';
import { blockId, commitOk, type Block, type Commit } from './block.ts';
import { verifyStateProof, type StateProof } from './merkle.ts';
import { fieldOf, hex, ratePublic, verifyWith, type RateInputs } from './zk.ts';

export interface ReviewPerson { proof: string; inputs: RateInputs; members: { block: Block; commit: Commit; proof: StateProof } }

/** «Эпоха» метки — от участника, выше любых минут сети (2^40 и больше), чтобы не совпасть с метками операций. */
export function reviewEpoch(subject: Did): number {
  const h = sha256(utf8(`aox/review-person/v1\n${subject}`));
  return 2 ** 40 + (h[0]! * 2 ** 32 + h[1]! * 2 ** 24 + h[2]! * 2 ** 16 + h[3]! * 2 ** 8 + h[4]!) % 2 ** 40;
}
/** Доказательство привязано к сделке и роли: чужое не переложить в другой отзыв. */
export const reviewPersonMessage = (o: { agreement: string; subject: Did; role: string }) =>
  hex(fieldOf(canonicalBytes({ v: 1, kind: 'review-person', agreement: o.agreement, subject: o.subject, role: o.role } as Json)));

/** Проверить метку человека в отзыве. Возвращает метку nf (один человек — одна метка о данном участнике) или ошибку. */
/** validators — доверенные валидаторы той сети, где закрыта сделка отзыва (TrustedChain этой справки). */
export async function verifyReviewPerson(body: { subject: Did; agreement: string; role: string; person?: unknown }, validators: Did[]): Promise<{ nf: string } | { error: string }> {
  const p = body.person as ReviewPerson | undefined;
  if (!p || typeof p.proof !== 'string' || !p.inputs || !p.members) return { error: 'метки человека нет' };
  if (p.inputs.epoch !== reviewEpoch(body.subject)) return { error: 'метка не о этом участнике' };
  if (p.inputs.msg !== reviewPersonMessage(body)) return { error: 'метка от другого отзыва' };
  const m = p.members;
  if (typeof m.block?.chain !== 'string' || blockId(m.block) !== m.commit?.block || m.commit.height !== m.block.height || !commitOk(m.commit, validators, m.block.chain))
    return { error: 'список участников не подтверждён валидаторами' };
  if (JSON.stringify(m.proof?.key) !== JSON.stringify(['members']) || !verifyStateProof(m.block.state, m.proof)) return { error: 'доказательство списка не сходится с корнем состояния' };
  const v = m.proof.value as { root?: string; roots?: string[] } | null;
  if (!v || !(v.root === p.inputs.root || v.roots?.includes(p.inputs.root))) return { error: 'корень не из списка участников сети' };
  if (!(await verifyWith('ratelimit', p.proof, ratePublic(p.inputs)))) return { error: 'доказательство не проходит' };
  return { nf: p.inputs.nf };
}
