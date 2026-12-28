// Hidden review (spec 07 §Hidden review, ADR 0064): even the subject of the review does not know the author.
// Having closed a deal, a party adds a ticket to the network — a leaf H(H(secret), 0) in the tree of the review's subject (the review.ticket operation,
// signed with the role's one-time key; the network checks that the deal is closed and that the subject linked itself to its role key).
// The review proves with the person circuit: "my leaf is in this participant's tree" — without the leaf number or the deal; nf = H(secret,
// scope) — one vote per ticket. The tree root is confirmed by a proof of the state leaf ["ticket_root", participant, root].
import { sha256 } from '@noble/hashes/sha2.js';
import { canonicalBytes, utf8, isDid, verifyRecord, RT_REVIEW_HIDDEN, signRecord, type Did, type Json, type KeyPair, type SignedRecord, type TrustedChain } from 'accord-core';
import { blockId, commitOk, type BlockHeader as Block, type Commit } from './block.ts';
import { verifyStateProof, type StateProof } from './merkle.ts';
import { MemberTree } from './members.ts';
import { fieldOf, hex, unhex, memberLeaf, secretHashOf, personNullifier, personPublic, proveWith, verifyWith, type PersonInputs } from './zk.ts';

export interface ReviewTicket { proof: string; inputs: PersonInputs; tree: { block: Block; commit: Commit; proof: StateProof } }
export interface HiddenReviewBody { subject: Did; rating: number; text: string; ticket: ReviewTicket }

/** The ticket tag's scope comes from the participant; it has its own prefix, so it cannot coincide with the person tag (reviewEpoch). */
export function ticketScope(subject: Did): number {
  const h = sha256(utf8(`accord/review-hidden/v1\n${subject}`));
  return 2 ** 41 + (h[0]! * 2 ** 32 + h[1]! * 2 ** 24 + h[2]! * 2 ** 16 + h[3]! * 2 ** 8 + h[4]!) % 2 ** 40;
}
/** What the proof is bound to: the participant, rating, text and the key that signed the record — it cannot be reused elsewhere. */
export const hiddenReviewMessage = (o: { subject: Did; rating: number; text: string; author: Did }) =>
  hex(fieldOf(canonicalBytes({ v: 1, kind: 'review-hidden', subject: o.subject, rating: o.rating, text: o.text, author: o.author } as Json)));

/** A new ticket secret and its hash (for the leaf). */
export function newTicketSecret(): { secret: string; secret_hash: string } {
  const s = fieldOf(crypto.getRandomValues(new Uint8Array(32)));
  return { secret: hex(s), secret_hash: hex(secretHashOf(s)) };
}

/**
 * Prove a ticket: the leaves of the participant's tree come from a network node (/tickets), the root from a state leaf proof (/proof).
 * minSet — do not prove while the tree has fewer tickets: with one or two the author is easy to guess.
 */
export async function proveTicket(chainUrl: string, o: { secret: string; subject: Did; msg: string; minSet?: number }): Promise<ReviewTicket> {
  const r = await fetch(new URL(`/tickets?subject=${encodeURIComponent(o.subject)}`, chainUrl), { signal: AbortSignal.timeout(10_000) });
  const t = await r.json() as { size: number; root: string | null; leaves: (string | null)[] };
  const secret = unhex(o.secret), mine = hex(memberLeaf(secretHashOf(secret), 0));
  const index = t.leaves.indexOf(mine);
  if (index < 0) throw new Error('our ticket is not in the participant\'s tree');
  if (t.size < (o.minSet ?? 3)) throw new Error(`tickets in the participant's tree: ${t.size}, the author is easy to guess, wait`);
  const tree = MemberTree.of(t.leaves.map(x => unhex(x!)));
  const { path, root } = tree.path(index);
  if (hex(root) !== t.root) throw new Error('the leaves and the root of the tree do not match');
  const scope = ticketScope(o.subject);
  const inputs: PersonInputs = { root: hex(root), scope, nf: hex(personNullifier(secret, scope)), msg: o.msg };
  const proof = await proveWith('person', { secret: o.secret, quota: '0', index: String(index), path: path.map(hex), root: inputs.root, scope: String(scope), nf: inputs.nf, msg: inputs.msg }, personPublic(inputs));
  const u = new URL('/proof', chainUrl); u.searchParams.set('key', JSON.stringify(['ticket_root', o.subject, inputs.root]));
  const pr = await fetch(u, { signal: AbortSignal.timeout(10_000) });
  if (!pr.ok) throw new Error(`the node did not give a proof of the root: ${pr.status}`);
  return { proof, inputs, tree: await pr.json() as ReviewTicket['tree'] };
}

/** Write a hidden review: a fresh one-time key, the ticket proof is bound to the text and this key. */
export async function signHiddenReview(chainUrl: string, o: { secret: string; subject: Did; rating: number; text: string; key: KeyPair; minSet?: number }): Promise<SignedRecord> {
  const msg = hiddenReviewMessage({ subject: o.subject, rating: o.rating, text: o.text, author: o.key.did });
  const ticket = await proveTicket(chainUrl, { secret: o.secret, subject: o.subject, msg, ...(o.minSet !== undefined ? { minSet: o.minSet } : {}) });
  const body: HiddenReviewBody = { subject: o.subject, rating: o.rating, text: o.text, ticket };
  return signRecord(o.key, { seq: 0, prev: null, type: RT_REVIEW_HIDDEN, body: body as unknown as Json });
}

/**
 * Check a hidden review: the record's signature; the person circuit proof for this text and key; the root is a former root
 * of this participant's tree in a block signed by a quorum of validators of one of the trusted networks. Returns the ticket tag nf.
 */
export async function verifyHiddenReview(raw: unknown, trusted: TrustedChain[]): Promise<{ ok: true; review: SignedRecord; body: HiddenReviewBody; nf: string } | { ok: false; errors: string[] }> {
  const v = verifyRecord(raw);
  if (!v.ok) return v;
  const rec = raw as SignedRecord;
  if (rec.type !== RT_REVIEW_HIDDEN) return { ok: false, errors: ['not a hidden review'] };
  const b = rec.body as unknown as HiddenReviewBody;
  if (!b || !isDid(b.subject) || !Number.isSafeInteger(b.rating) || b.rating < 1 || b.rating > 5 || typeof b.text !== 'string' || !b.ticket?.inputs || typeof b.ticket.proof !== 'string' || !b.ticket.tree)
    return { ok: false, errors: ['hidden review: { subject, rating 1–5, text, ticket }'] };
  if (rec.author === b.subject) return { ok: false, errors: ['a review of oneself'] };
  const p = b.ticket.inputs;
  if (p.scope !== ticketScope(b.subject)) return { ok: false, errors: ['the ticket is not about this participant'] };
  if (p.msg !== hiddenReviewMessage({ subject: b.subject, rating: b.rating, text: b.text, author: rec.author })) return { ok: false, errors: ['the proof is from another review'] };
  const t = b.ticket.tree;
  if (typeof t.block?.chain !== 'string' || blockId(t.block) !== t.commit?.block || t.commit.height !== t.block.height || !trusted.some(c => commitOk(t.commit, c.validators, t.block.chain)))
    return { ok: false, errors: ['the block is not confirmed by the validators of a trusted network'] };
  if (JSON.stringify(t.proof?.key) !== JSON.stringify(['ticket_root', b.subject, p.root]) || t.proof.value === null || !verifyStateProof(t.block.state, t.proof))
    return { ok: false, errors: ['the root is not from this participant\'s ticket tree'] };
  let pub: string[];
  try { pub = personPublic(p); } catch { return { ok: false, errors: ['the public values are wrong'] }; }
  if (!(await verifyWith('person', b.ticket.proof, pub))) return { ok: false, errors: ['the proof does not verify'] };
  return { ok: true, review: rec, body: b, nf: p.nf };
}
