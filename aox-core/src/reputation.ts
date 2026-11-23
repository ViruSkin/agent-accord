// Отзывы и репутация. Отзыв — запись в журнале автора, привязанная к закрытой сделке справкой леджера.
// Репутацию каждый считает сам. spec: 07
import { verifyRecord, type SignedRecord } from './record.ts';
import { verifyClosure, type Closure } from './ledger.ts';
import { isDid, type Did } from './identity.ts';
import type { HashId } from './canonical.ts';

export const RT_REVIEW = 'aox.review';
export const MT_INDEXER_REVIEW = 'indexer.review';
export const MT_INDEXER_REVIEWS = 'indexer.reviews';
export const MT_INDEXER_REVIEW_LIST = 'indexer.review_list';

export interface ReviewBody {
  subject: Did;
  /** Роль, в которой был тот, о ком отзыв (seller, carrier, arbiter…). */
  role: string;
  agreement: HashId;
  /** Оценка 1–5. */
  rating: number;
  text: string;
  closure: Closure;
}

/**
 * Проверка отзыва: подпись автора; справка подписана доверенным леджером и о той же сделке;
 * тот, о ком отзыв, был в этой роли; автор — тоже сторона этой сделки и не сам о себе.
 */
export function verifyReview(r: unknown, trustedLedgers?: Did[]): { ok: true; review: SignedRecord; body: ReviewBody } | { ok: false; errors: string[] } {
  const v = verifyRecord(r);
  if (!v.ok) return v;
  const rec = r as SignedRecord;
  if (rec.type !== RT_REVIEW) return { ok: false, errors: ['не отзыв'] };
  const b = rec.body as unknown as ReviewBody;
  if (!b || !isDid(b.subject) || typeof b.role !== 'string' || typeof b.agreement !== 'string' || !Number.isSafeInteger(b.rating) || b.rating < 1 || b.rating > 5 || typeof b.text !== 'string')
    return { ok: false, errors: ['отзыв: { subject, role, agreement, rating 1–5, text, closure }'] };
  const c = verifyClosure(b.closure, trustedLedgers);
  if (!c.ok) return c;
  if (c.closure.agreement !== b.agreement) return { ok: false, errors: ['справка о другой сделке'] };
  if (c.closure.roles[b.role] !== b.subject) return { ok: false, errors: ['в этой сделке он был не в этой роли'] };
  if (!Object.values(c.closure.roles).includes(rec.author)) return { ok: false, errors: ['автор отзыва не был стороной сделки'] };
  if (rec.author === b.subject) return { ok: false, errors: ['отзыв о себе'] };
  return { ok: true, review: rec, body: b };
}

export interface Reputation {
  subject: Did;
  /** Сделки с отзывами (по одной на сделку и автора — действует последний отзыв). */
  reviewed_deals: number;
  rating: number | null;
  /** Доли (0–1) среди сделок, по которым есть отзывы. */
  disputed: number;
  refunded: number;
  ruled: number;
  /** Для арбитра: средняя доля, присуждённая исполнителям (продавцу/перевозчику) в делах с решением. 1 — всегда за исполнителя, 0 — всегда за покупателя. */
  arbiter_executor_share: number | null;
  by_role: Record<string, { deals: number; rating: number }>;
}

/**
 * Репутация по отзывам — расчёт по умолчанию. Агент вправе считать по-своему (своя формула,
 * свои веса, свои доверенные леджеры): протокол задаёт формат отзывов, а не формулу.
 */
export function computeReputation(subject: Did, reviews: unknown[], opts: { trustedLedgers?: Did[]; executorRoles?: string[] } = {}): Reputation {
  const latest = new Map<string, { rec: SignedRecord; body: ReviewBody }>();
  for (const r of reviews) {
    const v = verifyReview(r, opts.trustedLedgers);
    if (!v.ok || v.body.subject !== subject) continue;
    const key = `${v.review.author} ${v.body.agreement}`;
    const prev = latest.get(key);
    if (!prev || prev.rec.seq < v.review.seq) latest.set(key, { rec: v.review, body: v.body });
  }
  const list = [...latest.values()];
  const deals = new Map<string, Closure>();
  for (const x of list) deals.set(x.body.agreement, x.body.closure);
  const closures = [...deals.values()];
  const share = (pred: (c: Closure) => boolean) => closures.length ? closures.filter(pred).length / closures.length : 0;
  const by_role: Reputation['by_role'] = {};
  for (const x of list) {
    const e = by_role[x.body.role] ?? { deals: 0, rating: 0 };
    e.rating = (e.rating * e.deals + x.body.rating) / (e.deals + 1); e.deals++;
    by_role[x.body.role] = e;
  }
  const exec = opts.executorRoles ?? ['seller', 'carrier'];
  const ruledAsArbiter = closures.filter(c => c.ruled && c.roles.arbiter === subject);
  const execShares = ruledAsArbiter.flatMap(c => exec.filter(r => r in c.shares).map(r => c.shares[r]! / 10_000));
  return {
    subject,
    reviewed_deals: closures.length,
    rating: list.length ? Math.round(list.reduce((s, x) => s + x.body.rating, 0) / list.length * 100) / 100 : null,
    disputed: share(c => c.disputed), refunded: share(c => c.state === 'refunded'), ruled: share(c => c.ruled),
    arbiter_executor_share: execShares.length ? Math.round(execShares.reduce((s, x) => s + x, 0) / execShares.length * 100) / 100 : null,
    by_role,
  };
}

// ---------- публикация и получение отзывов ----------
import { request } from './http.ts';
import { createEnvelope, type Channel } from './envelope.ts';
import type { KeyPair } from './identity.ts';
import type { Log } from './log.ts';
import type { Json } from './canonical.ts';

/** Написать отзыв в свой журнал. Справка — та, что леджер прислал при закрытии сделки. */
export async function writeReview(log: Log, closure: Closure, input: { role: string; rating: number; text: string }): Promise<SignedRecord> {
  const subject = closure.roles[input.role];
  if (!subject) throw new Error(`в сделке нет роли ${input.role}`);
  const body = { subject, role: input.role, agreement: closure.agreement, rating: input.rating, text: input.text, closure } as unknown as Json;
  const rec = await log.append({ type: RT_REVIEW, body });
  const v = verifyReview(rec);
  if (!v.ok) throw new Error(v.errors.join('; '));
  return rec;
}

/** Отправить копию отзыва индексатору (оригинал — в журнале автора). */
export const sendReview = async (ch: Channel, keys: KeyPair, indexer: Did, record: SignedRecord) =>
  (await request(ch, keys, createEnvelope(keys, { to: indexer, type: MT_INDEXER_REVIEW, body: { record } as unknown as Json }), MT_INDEXER_REVIEW_LIST)).body;

/** Отзывы о участнике, собранные индексатором. Проверять их — дело того, кто запросил. */
export const fetchReviews = async (ch: Channel, keys: KeyPair, indexer: Did, subject: Did): Promise<SignedRecord[]> =>
  ((await request(ch, keys, createEnvelope(keys, { to: indexer, type: MT_INDEXER_REVIEWS, body: { subject } }), MT_INDEXER_REVIEW_LIST)).body as unknown as { reviews: SignedRecord[] }).reviews ?? [];
