// Скрытый отзыв (spec 07 §Скрытый отзыв, ADR 0064): автора не знает даже тот, о ком отзыв.
// Закрыв сделку, сторона вносит в сеть билет — лист H(H(secret), 0) в дереве того, о ком отзыв (операция review.ticket,
// её подписывает одноразовый ключ роли, сеть проверяет, что сделка закрыта и что тот сам связал себя с ключом своей роли).
// Отзыв доказывает по схеме person: «мой лист в дереве этого участника» — без номера листа и сделки; nf = H(secret,
// область) — один голос на билет. Корень дерева подтверждён доказательством листа состояния ["ticket_root", участник, корень].
import { sha256 } from '@noble/hashes/sha2.js';
import { canonicalBytes, utf8, isDid, verifyRecord, RT_REVIEW_HIDDEN, signRecord, type Did, type Json, type KeyPair, type SignedRecord, type TrustedChain } from 'accord-core';
import { blockId, commitOk, type BlockHeader as Block, type Commit } from './block.ts';
import { verifyStateProof, type StateProof } from './merkle.ts';
import { MemberTree } from './members.ts';
import { fieldOf, hex, unhex, memberLeaf, secretHashOf, personNullifier, personPublic, proveWith, verifyWith, type PersonInputs } from './zk.ts';

export interface ReviewTicket { proof: string; inputs: PersonInputs; tree: { block: Block; commit: Commit; proof: StateProof } }
export interface HiddenReviewBody { subject: Did; rating: number; text: string; ticket: ReviewTicket }

/** Область метки билета — от участника; своя приставка: с меткой человека (reviewEpoch) не совпасть. */
export function ticketScope(subject: Did): number {
  const h = sha256(utf8(`accord/review-hidden/v1\n${subject}`));
  return 2 ** 41 + (h[0]! * 2 ** 32 + h[1]! * 2 ** 24 + h[2]! * 2 ** 16 + h[3]! * 2 ** 8 + h[4]!) % 2 ** 40;
}
/** К чему привязано доказательство: участник, оценка, текст и ключ, подписавший запись, — переложить нельзя. */
export const hiddenReviewMessage = (o: { subject: Did; rating: number; text: string; author: Did }) =>
  hex(fieldOf(canonicalBytes({ v: 1, kind: 'review-hidden', subject: o.subject, rating: o.rating, text: o.text, author: o.author } as Json)));

/** Новый секрет билета и его хеш (в лист). */
export function newTicketSecret(): { secret: string; secret_hash: string } {
  const s = fieldOf(crypto.getRandomValues(new Uint8Array(32)));
  return { secret: hex(s), secret_hash: hex(secretHashOf(s)) };
}

/**
 * Доказать билет: листы дерева участника — у узла сети (/tickets), корень — доказательством листа состояния (/proof).
 * minSet — не доказывать, пока в дереве меньше билетов: при одном-двух автора легко угадать.
 */
export async function proveTicket(chainUrl: string, o: { secret: string; subject: Did; msg: string; minSet?: number }): Promise<ReviewTicket> {
  const r = await fetch(new URL(`/tickets?subject=${encodeURIComponent(o.subject)}`, chainUrl), { signal: AbortSignal.timeout(10_000) });
  const t = await r.json() as { size: number; root: string | null; leaves: (string | null)[] };
  const secret = unhex(o.secret), mine = hex(memberLeaf(secretHashOf(secret), 0));
  const index = t.leaves.indexOf(mine);
  if (index < 0) throw new Error('нашего билета в дереве участника нет');
  if (t.size < (o.minSet ?? 3)) throw new Error(`в дереве участника ${t.size} билетов: автора легко угадать, подождите`);
  const tree = MemberTree.of(t.leaves.map(x => unhex(x!)));
  const { path, root } = tree.path(index);
  if (hex(root) !== t.root) throw new Error('листы и корень дерева не сходятся');
  const scope = ticketScope(o.subject);
  const inputs: PersonInputs = { root: hex(root), scope, nf: hex(personNullifier(secret, scope)), msg: o.msg };
  const proof = await proveWith('person', { secret: o.secret, quota: '0', index: String(index), path: path.map(hex), root: inputs.root, scope: String(scope), nf: inputs.nf, msg: inputs.msg }, personPublic(inputs));
  const u = new URL('/proof', chainUrl); u.searchParams.set('key', JSON.stringify(['ticket_root', o.subject, inputs.root]));
  const pr = await fetch(u, { signal: AbortSignal.timeout(10_000) });
  if (!pr.ok) throw new Error(`узел не дал доказательства корня: ${pr.status}`);
  return { proof, inputs, tree: await pr.json() as ReviewTicket['tree'] };
}

/** Записать скрытый отзыв: свежий одноразовый ключ, доказательство билета привязано к тексту и этому ключу. */
export async function signHiddenReview(chainUrl: string, o: { secret: string; subject: Did; rating: number; text: string; key: KeyPair; minSet?: number }): Promise<SignedRecord> {
  const msg = hiddenReviewMessage({ subject: o.subject, rating: o.rating, text: o.text, author: o.key.did });
  const ticket = await proveTicket(chainUrl, { secret: o.secret, subject: o.subject, msg, ...(o.minSet !== undefined ? { minSet: o.minSet } : {}) });
  const body: HiddenReviewBody = { subject: o.subject, rating: o.rating, text: o.text, ticket };
  return signRecord(o.key, { seq: 0, prev: null, type: RT_REVIEW_HIDDEN, body: body as unknown as Json });
}

/**
 * Проверить скрытый отзыв: подпись записи; доказательство по схеме person к этому тексту и ключу; корень — бывший корень
 * дерева этого участника в блоке, подписанном кворумом валидаторов одной из доверенных сетей. Возвращает метку билета nf.
 */
export async function verifyHiddenReview(raw: unknown, trusted: TrustedChain[]): Promise<{ ok: true; review: SignedRecord; body: HiddenReviewBody; nf: string } | { ok: false; errors: string[] }> {
  const v = verifyRecord(raw);
  if (!v.ok) return v;
  const rec = raw as SignedRecord;
  if (rec.type !== RT_REVIEW_HIDDEN) return { ok: false, errors: ['не скрытый отзыв'] };
  const b = rec.body as unknown as HiddenReviewBody;
  if (!b || !isDid(b.subject) || !Number.isSafeInteger(b.rating) || b.rating < 1 || b.rating > 5 || typeof b.text !== 'string' || !b.ticket?.inputs || typeof b.ticket.proof !== 'string' || !b.ticket.tree)
    return { ok: false, errors: ['скрытый отзыв: { subject, rating 1–5, text, ticket }'] };
  if (rec.author === b.subject) return { ok: false, errors: ['отзыв о себе'] };
  const p = b.ticket.inputs;
  if (p.scope !== ticketScope(b.subject)) return { ok: false, errors: ['билет не о этом участнике'] };
  if (p.msg !== hiddenReviewMessage({ subject: b.subject, rating: b.rating, text: b.text, author: rec.author })) return { ok: false, errors: ['доказательство от другого отзыва'] };
  const t = b.ticket.tree;
  if (typeof t.block?.chain !== 'string' || blockId(t.block) !== t.commit?.block || t.commit.height !== t.block.height || !trusted.some(c => commitOk(t.commit, c.validators, t.block.chain)))
    return { ok: false, errors: ['блок не подтверждён валидаторами доверенной сети'] };
  if (JSON.stringify(t.proof?.key) !== JSON.stringify(['ticket_root', b.subject, p.root]) || t.proof.value === null || !verifyStateProof(t.block.state, t.proof))
    return { ok: false, errors: ['корень не из дерева билетов этого участника'] };
  let pub: string[];
  try { pub = personPublic(p); } catch { return { ok: false, errors: ['открытые значения неверны'] }; }
  if (!(await verifyWith('person', b.ticket.proof, pub))) return { ok: false, errors: ['доказательство не проходит'] };
  return { ok: true, review: rec, body: b, nf: p.nf };
}
