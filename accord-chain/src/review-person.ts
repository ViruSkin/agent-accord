// One person — one vote about a participant (spec 07 §Person's vote, ADR 0057, 0060). The review carries a tag nf with
// a person circuit proof: "I am on the network's roll of people" (one leaf for a person however many passports, spec 12, ADR 0163),
// nf = H(secret, participant's scope). There is no number — one person gives exactly one tag about a given participant; tags about different
// participants cannot be linked to each other or to a person. The list root is confirmed by a proof of a state leaf.
import { sha256 } from '@noble/hashes/sha2.js';
import { canonicalBytes, utf8, type Did, type Json } from 'accord-core';
import { blockId, commitOk, type BlockHeader as Block, type Commit } from './block.ts';
import { verifyStateProof, type StateProof } from './merkle.ts';
import { fieldOf, hex, personPublic, verifyWith, type PersonInputs } from './zk.ts';

export interface ReviewPerson { proof: string; inputs: PersonInputs; members: { block: Block; commit: Commit; proof: StateProof } }

/** The tag's scope comes from the participant (the person circuit has its own purpose tag, it will not coincide with operation tags). */
export function reviewEpoch(subject: Did): number {
  const h = sha256(utf8(`accord/review-person/v1\n${subject}`));
  return 2 ** 40 + (h[0]! * 2 ** 32 + h[1]! * 2 ** 24 + h[2]! * 2 ** 16 + h[3]! * 2 ** 8 + h[4]!) % 2 ** 40;
}
/**
 * The proof is bound to the deal, the subject's role and the author's role: someone else's cannot be moved into another review,
 * including a review by the other party of the same deal about the same participant.
 */
export const reviewPersonMessage = (o: { agreement: string; subject: Did; role: string; by: string }) =>
  hex(fieldOf(canonicalBytes({ v: 2, kind: 'review-person', agreement: o.agreement, subject: o.subject, role: o.role, by: o.by } as Json)));

/** Whether the root in the proof is of the network's roll of people, confirmed by the validators. null — yes. */
export function membersError(p: ReviewPerson, validators: Did[]): string | null {
  const m = p.members;
  if (typeof m.block?.chain !== 'string' || blockId(m.block) !== m.commit?.block || m.commit.height !== m.block.height || !commitOk(m.commit, validators, m.block.chain))
    return 'the participant list is not confirmed by validators';
  if (JSON.stringify(m.proof?.key) !== JSON.stringify(['people']) || !verifyStateProof(m.block.state, m.proof)) return 'the list proof does not match the state root';
  const v = m.proof.value as { root?: string; roots?: string[] } | null;
  return v && (v.root === p.inputs.root || v.roots?.includes(p.inputs.root)) ? null : 'the root is not from the network\'s participant list';
}

/** Check the person tag in a review. Returns the tag nf (one person — one tag about a given participant) or an error. */
/** validators — the trusted validators of the network where the review's deal was closed (TrustedChain of that certificate). */
export async function verifyReviewPerson(body: { subject: Did; agreement: string; role: string; person?: unknown; author_proof?: { role?: unknown }; closure?: { closure?: { closed_at?: unknown } } }, validators: Did[]): Promise<{ nf: string } | { error: string }> {
  const p = body.person as ReviewPerson | undefined;
  if (!p || typeof p.proof !== 'string' || !p.inputs || !p.members) return { error: 'no person tag' };
  const by = body.author_proof?.role, closedAt = body.closure?.closure?.closed_at;
  if (typeof by !== 'string' || typeof closedAt !== 'number') return { error: 'the review has no author role or deal closing time' };
  if (p.inputs.scope !== reviewEpoch(body.subject)) return { error: 'the tag is not about this participant' };
  if (p.inputs.msg !== reviewPersonMessage({ ...body, by })) return { error: 'the tag is from another review' };
  const e = membersError(p, validators);
  if (e) return { error: e };
  // the list is not older than the deal's closing: a passport revoked before it does not give a vote by the former root
  if (!(p.members.block.time >= closedAt)) return { error: 'the participant list is older than the deal closing' };
  let pub: string[];
  try { pub = personPublic(p.inputs); } catch { return { error: 'the public values of the tag are wrong' }; }
  if (!(await verifyWith('person', p.proof, pub))) return { error: 'the proof does not verify' };
  return { nf: p.inputs.nf };
}
