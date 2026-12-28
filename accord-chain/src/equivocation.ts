// A validator's equivocation (spec 12 §Equivocation): two signed votes by one validator for different blocks
// at one height, in one round and step. Anyone can check the proof; the network seizes the stake and removes the role.
import { voteEvidenceOk, type KeyHistory, type Vote } from './block.ts';

export interface Equivocation { validator: string; height: number; round: number; kind: Vote['kind']; key: string }

/** Check a pair of votes: null — this is not a proof (with the reason in errors). */
export function equivocationOf(votes: unknown, chain: string, kh?: KeyHistory): { ok: true; e: Equivocation } | { ok: false; error: string } {
  if (!Array.isArray(votes) || votes.length !== 2) return { ok: false, error: 'votes: two votes' };
  const [a, b] = votes as [Vote, Vote];
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return { ok: false, error: 'votes: two votes' };
  if (a.chain !== chain || b.chain !== chain) return { ok: false, error: 'a vote from another network' };
  if (a.validator !== b.validator) return { ok: false, error: 'votes by different validators' };
  if (a.kind !== b.kind || a.height !== b.height || a.round !== b.round) return { ok: false, error: 'votes for different steps' };
  if (!Number.isSafeInteger(a.height) || !Number.isSafeInteger(a.round)) return { ok: false, error: 'height, round: integers' };
  if (a.block === b.block) return { ok: false, error: 'votes for the same block — not an equivocation' };
  if (!voteEvidenceOk(a, kh) || !voteEvidenceOk(b, kh)) return { ok: false, error: 'a vote\'s signature does not match' };
  return { ok: true, e: { validator: a.validator, height: a.height, round: a.round, kind: a.kind, key: `${a.validator}:${a.height}:${a.round}:${a.kind}` } };
}
