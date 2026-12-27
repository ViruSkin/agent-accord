// Отзывы и репутация. Отзыв — запись в журнале автора, привязанная к закрытой сделке справкой сети Accord:
// закрытие подписано больше чем 2/3 валидаторов. Репутацию каждый считает сам. spec: 07
import { verifyRecord, signRecord, recordId, type SignedRecord } from './record.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { canonicalBytes, type HashId, type Json } from './canonical.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { verifyQuote, verifyDealKeyBinding, dealKeyBinding, type Quote, type DealKeyBinding } from './quote.ts';
import { verifyOffer, offerId, type Offer } from './agreement.ts';

export const RT_REVIEW = 'accord.review';
export const MT_INDEXER_REVIEW = 'indexer.review';
export const MT_INDEXER_REVIEWS = 'indexer.reviews';
export const MT_INDEXER_REVIEW_LIST = 'indexer.review_list';
/** Подписка на отзывы об участнике (spec 07): прошлые сразу, новые — в момент, когда индексатор их принял. */
export const MT_INDEXER_REVIEWS_WATCH = 'indexer.reviews.watch';
export const MT_INDEXER_REVIEWS_PUSH = 'indexer.reviews.push';
/** Отметка для круга доверия (spec 07 §Круг доверия): «этот анонимный отзыв — мой»; закрытая запись в журнале автора. */
export const RT_REVIEW_CLAIM = 'accord.review.claim';
/**
 * Скрытый отзыв (spec 07 §Скрытый отзыв, ADR 0064): автор доказывает билет в дереве того, о ком отзыв, не называя
 * сделку. Подписан одноразовым ключом; проверка доказательства — в accord-chain (verifyHiddenReview).
 */
export const RT_REVIEW_HIDDEN = 'accord.review.hidden';
export const REVIEW_CLAIM_DOMAIN = 'accord/review-claim/v1\n';

// ---------- справка о закрытии сделки в сети Accord ----------

/** Закрытие закрытого эскроу в сети: роли — одноразовые ключи сделки, сумм нет. */
export interface ChainClosure {
  v: 1;
  /** did сети (genesis.ledger). */
  chain: Did;
  agreement: HashId;
  /** Одноразовые ключи ролей сделки. */
  keys: Record<string, Did>;
  refunded: boolean;
  disputed: boolean;
  ruled: boolean;
  settled_by_agreement: boolean;
  /** Чьи залоги ушли на плату арбитру — проигравшие роли (из решения). */
  forfeit: string[];
  closed_at: number;
}
/** Справка: закрытие и подписи валидаторов сети. */
export interface ClosureCert { closure: ChainClosure; sigs: { validator: Did; sig: string }[] }
/** Сеть, которой доверяем, и её валидаторы. */
export interface TrustedChain { chain: Did; validators: Did[] }

export const CHAIN_CLOSURE_DOMAIN = 'accord/closure/v1\n';
export const closureCertBytes = (c: ChainClosure) => concat(utf8(CHAIN_CLOSURE_DOMAIN), canonicalBytes(c as unknown as Json));
export const signChainClosure = (keys: KeyPair, c: ChainClosure) => ({ validator: keys.did, sig: toB64u(signBytes(keys, closureCertBytes(c))) });

/** Проверка справки: больше 2/3 валидаторов доверенной сети подписали это закрытие. */
export function verifyClosureCert(raw: unknown, trusted: TrustedChain[]): { ok: true; closure: ChainClosure } | { ok: false; errors: string[] } {
  const x = raw as ClosureCert;
  const c = x?.closure;
  if (!c || c.v !== 1 || !isDid(c.chain) || typeof c.agreement !== 'string' || !c.keys || typeof c.keys !== 'object' || !Array.isArray(x.sigs)) return { ok: false, errors: ['справка: неверный формат'] };
  const t = trusted.find(z => z.chain === c.chain);
  if (!t) return { ok: false, errors: ['справка: сеть не из доверенных'] };
  const bytes = closureCertBytes(c);
  const ok = new Set<Did>();
  for (const s of x.sigs) {
    if (!t.validators.includes(s.validator) || ok.has(s.validator)) continue;
    try { if (verifyBytes(s.validator, fromB64u(s.sig), bytes)) ok.add(s.validator); } catch { /* */ }
  }
  if (ok.size < Math.floor(2 * t.validators.length / 3) + 1) return { ok: false, errors: ['справка: мало подписей валидаторов'] };
  return { ok: true, closure: c };
}

// ---------- отзыв ----------

export interface ReviewBody {
  subject: Did;
  /** Роль, в которой был тот, о ком отзыв (seller, carrier, arbiter…). */
  role: string;
  agreement: HashId;
  /** Оценка 1–5. */
  rating: number;
  text: string;
  closure: ClosureCert;
  /**
   * Чем тот, о ком отзыв, сам связал себя с ключом своей роли: его котировка с ключом сделки
   * (deal_key) или его предложение (payment.keys). Подписано им самим.
   */
  link: Quote | Offer | DealKeyBinding;
  /** Автор был стороной сделки: подпись ключом своей роли в этой сделке. */
  author_proof: { role: string; sig: string };
  /** Метка человека (spec 07 §Голос человека): один человек — один голос о участнике. Проверяет сеть-ориентированный код (accord-chain). */
  person?: Json;
}

export const REVIEW_AUTHOR_DOMAIN = 'accord/review-author/v1\n';
const authorBytes = (o: { agreement: string; author: Did; subject: Did; role: string }) => concat(utf8(REVIEW_AUTHOR_DOMAIN), canonicalBytes({ agreement: o.agreement, author: o.author, subject: o.subject, role: o.role }));

/** Ключ роли из связи: котировка (deal_key) или предложение (payment.keys[роль]). null — связь не годится. */
export function linkedRoleKey(link: unknown, subject: Did, role: string, agreement: string): Did | null {
  const l = link as Record<string, unknown> | null;
  if (!l || typeof l !== 'object') return null;
  // привязка ключа сделки (анонимный отзыв): без адресата котировки
  if ('deal_key' in l) { const b = verifyDealKeyBinding(l); return b && b.issuer === subject ? b.deal_key : null; }
  if ('issuer' in l) {
    const v = verifyQuote(l);
    if (!v.ok || v.quote.issuer !== subject) return null;
    const k = (v.quote.terms as { deal_key?: unknown } | null)?.deal_key;
    return isDid(k) ? k : null;
  }
  const v = verifyOffer(l);
  if (!v.ok || v.offer.author !== subject || offerId(v.offer) !== agreement) return null;
  const k = ((v.offer.terms as { payment?: { keys?: Record<string, unknown> } } | null)?.payment?.keys ?? {})[role];
  return isDid(k) ? k : null;
}

/**
 * Проверка отзыва: подпись автора; справка подписана валидаторами доверенной сети и о той же сделке;
 * тот, о ком отзыв, сам связал себя с ключом этой роли; автор — сторона этой сделки (подпись ключом
 * своей роли) и не сам о себе.
 */
export function verifyReview(r: unknown, trusted: TrustedChain[] = []): { ok: true; review: SignedRecord; body: ReviewBody; closure: ChainClosure; anonymous: boolean } | { ok: false; errors: string[] } {
  const v = verifyRecord(r);
  if (!v.ok) return v;
  const rec = r as SignedRecord;
  if (rec.type !== RT_REVIEW) return { ok: false, errors: ['не отзыв'] };
  const b = rec.body as unknown as ReviewBody;
  if (!b || !isDid(b.subject) || typeof b.role !== 'string' || typeof b.agreement !== 'string' || !Number.isSafeInteger(b.rating) || b.rating < 1 || b.rating > 5 || typeof b.text !== 'string' || !b.author_proof)
    return { ok: false, errors: ['отзыв: { subject, role, agreement, rating 1–5, text, closure, link, author_proof }'] };
  const c = verifyClosureCert(b.closure, trusted);
  if (!c.ok) return c;
  const cl = c.closure;
  if (cl.agreement !== b.agreement) return { ok: false, errors: ['справка о другой сделке'] };
  const key = linkedRoleKey(b.link, b.subject, b.role, b.agreement);
  if (!key || cl.keys[b.role] !== key) return { ok: false, errors: ['в этой сделке он был не в этой роли'] };
  if (rec.author === b.subject) return { ok: false, errors: ['отзыв о себе'] };
  const ak = cl.keys[b.author_proof.role];
  let sig: Uint8Array;
  try { sig = fromB64u(b.author_proof.sig); } catch { return { ok: false, errors: ['автор: подпись'] }; }
  if (!ak || ak === key || !verifyBytes(ak, sig, authorBytes({ agreement: b.agreement, author: rec.author, subject: b.subject, role: b.role })))
    return { ok: false, errors: ['автор отзыва не был стороной сделки'] };
  // анонимный отзыв (spec 07 §Анонимный отзыв): автор записи — сам одноразовый ключ его роли в этой сделке
  return { ok: true, review: rec, body: b, closure: cl, anonymous: rec.author === ak };
}

export interface Reputation {
  subject: Did;
  /** Разных людей среди авторов (по меткам человека); null — метки не проверялись. */
  people: number | null;
  /** Средняя оценка: один человек — один голос (его последний отзыв о участнике). */
  people_rating: number | null;
  /** Сделки с отзывами (по одной на сделку и автора — действует последний отзыв). */
  reviewed_deals: number;
  rating: number | null;
  /** Доли (0–1) среди сделок, по которым есть отзывы. */
  disputed: number;
  refunded: number;
  ruled: number;
  /** Для арбитра: доля дел с решением, где не проиграл ни один исполнитель (продавец/перевозчик). 1 — всегда за исполнителя, 0 — всегда против. */
  arbiter_executor_share: number | null;
  by_role: Record<string, { deals: number; rating: number }>;
  /** Круг доверия агента (если передан): отзывы его людей и оценка, где их голос весит weight. */
  circle?: { reviews: number; rating: number | null; weighted_rating: number | null; weight: number };
  /** Скрытые отзывы (если агент передал проверенные): один билет — один голос, действует последний. Сделка не названа. */
  hidden?: { reviews: number; rating: number | null };
}

/**
 * Репутация по отзывам — расчёт по умолчанию. Агент вправе считать по-своему (своя формула,
 * свои веса, свои доверенные сети): протокол задаёт формат отзывов, а не формулу.
 */
/**
 * aliases — другие did того же участника, которые агент сам связал с ним по якорю репутации (ADR 0012):
 * их отзывы считаются отзывами о subject.
 */
/**
 * persons — проверенные метки человека: подпись записи отзыва → метка nf (accord-chain verifyReviewPerson). По ним — голос
 * человека: сколько бы сделок ни было между своими, у одного человека о участнике один голос.
 */
export function computeReputation(subject: Did, reviews: unknown[], opts: { trustedChains?: TrustedChain[]; executorRoles?: string[]; aliases?: Did[]; persons?: Record<string, string>; circle?: CircleInput; hidden?: Record<string, string> } = {}): Reputation {
  const subjects = new Set<Did>([subject, ...(opts.aliases ?? [])]);
  const later = (a: SignedRecord, b: SignedRecord) => a.created_at > b.created_at || (a.created_at === b.created_at && a.seq > b.seq);
  const latest = new Map<string, { rec: SignedRecord; body: ReviewBody; closure: ChainClosure }>();
  for (const r of reviews) {
    const v = verifyReview(r, opts.trustedChains ?? []);
    if (!v.ok || !subjects.has(v.body.subject)) continue;
    // одна сторона сделки — один голос о данном участнике: именной и анонимный отзыв одной роли — один отзыв, действует последний
    const key = `${v.body.agreement} ${v.body.author_proof.role} ${v.body.subject}`;
    const prev = latest.get(key);
    if (!prev || later(v.review, prev.rec)) latest.set(key, { rec: v.review, body: v.body, closure: v.closure });
  }
  const list = [...latest.values()];
  const deals = new Map<string, { c: ChainClosure; role: string }>();
  for (const x of list) deals.set(x.body.agreement, { c: x.closure, role: x.body.role });
  const closures = [...deals.values()];
  const share = (pred: (c: ChainClosure) => boolean) => closures.length ? closures.filter(x => pred(x.c)).length / closures.length : 0;
  const by_role: Reputation['by_role'] = {};
  for (const x of list) {
    const e = by_role[x.body.role] ?? { deals: 0, rating: 0 };
    e.rating = (e.rating * e.deals + x.body.rating) / (e.deals + 1); e.deals++;
    by_role[x.body.role] = e;
  }
  const exec = opts.executorRoles ?? ['seller', 'carrier'];
  const asArbiter = closures.filter(x => x.c.ruled && x.role === 'arbiter');
  const execWins: number[] = asArbiter.map(x => (x.c.forfeit.some(r => exec.includes(r)) ? 0 : 1));
  let people: number | null = null, people_rating: number | null = null;
  if (opts.persons) {
    const byNf = new Map<string, SignedRecord & { _r: number }>();
    for (const x of list) {
      const nf = opts.persons[x.rec.sig];
      if (!nf) continue;
      const p = byNf.get(nf);
      if (!p || later(x.rec, p)) byNf.set(nf, { ...x.rec, _r: x.body.rating });
    }
    people = byNf.size;
    people_rating = byNf.size ? Math.round([...byNf.values()].reduce((s, x) => s + x._r, 0) / byNf.size * 100) / 100 : null;
  }
  return {
    subject, people, people_rating,
    reviewed_deals: closures.length,
    rating: list.length ? Math.round(list.reduce((s, x) => s + x.body.rating, 0) / list.length * 100) / 100 : null,
    disputed: share(c => c.disputed), refunded: share(c => c.refunded), ruled: share(c => c.ruled),
    arbiter_executor_share: execWins.length ? Math.round(execWins.reduce((s, x) => s + x, 0) / execWins.length * 100) / 100 : null,
    by_role,
    ...(opts.circle ? { circle: circleOf(list.map(x => ({ rec: x.rec, rating: x.body.rating })), opts.circle) } : {}),
    ...(opts.hidden ? { hidden: hiddenOf(reviews, subjects, opts.hidden, later) } : {}),
  };
}

/** Скрытые отзывы: проверенные (подпись → метка билета nf), о данном участнике; по метке действует последний. */
function hiddenOf(reviews: unknown[], subjects: Set<Did>, nfs: Record<string, string>, later: (a: SignedRecord, b: SignedRecord) => boolean): { reviews: number; rating: number | null } {
  const byNf = new Map<string, SignedRecord>();
  for (const r of reviews) {
    const rec = r as SignedRecord;
    if (!rec || rec.type !== RT_REVIEW_HIDDEN || !nfs[rec.sig] || !verifyRecord(rec).ok) continue;
    const b = rec.body as { subject?: unknown; rating?: unknown };
    if (!subjects.has(b.subject as Did) || !Number.isSafeInteger(b.rating)) continue;
    const prev = byNf.get(nfs[rec.sig]!);
    if (!prev || later(rec, prev)) byNf.set(nfs[rec.sig]!, rec);
  }
  const rs = [...byNf.values()].map(x => (x.body as { rating: number }).rating);
  return { reviews: rs.length, rating: rs.length ? Math.round(rs.reduce((s, x) => s + x, 0) / rs.length * 100) / 100 : null };
}

// ---------- круг доверия (spec 07 §Круг доверия) ----------

/**
 * Круг доверия агента: люди, которых выбрал сам человек (members — их did). claims — отметки «анонимный отзыв мой» из
 * их журналов: подпись отзыва → did. Именной отзыв человека из круга узнаётся по автору записи. weight — во сколько раз
 * его голос весомее голоса незнакомого (по умолчанию 5). Протокол формулу не задаёт — это расчёт по умолчанию.
 */
export interface CircleInput { members: Did[]; claims?: Record<string, Did>; weight?: number }
function circleOf(list: { rec: SignedRecord; rating: number }[], c: CircleInput): NonNullable<Reputation['circle']> {
  const members = new Set(c.members), weight = c.weight ?? 5;
  const inCircle = (r: SignedRecord) => members.has(r.author) || (c.claims?.[r.sig] !== undefined && members.has(c.claims[r.sig]!));
  const mine = list.filter(x => inCircle(x.rec));
  const round = (x: number) => Math.round(x * 100) / 100;
  let w = 0, s = 0;
  for (const x of list) { const k = inCircle(x.rec) ? weight : 1; w += k; s += k * x.rating; }
  return { reviews: mine.length, rating: mine.length ? round(mine.reduce((a, x) => a + x.rating, 0) / mine.length) : null, weighted_rating: w ? round(s / w) : null, weight };
}

const claimBytes = (review: string, by: Did) => concat(utf8(REVIEW_CLAIM_DOMAIN), canonicalBytes({ review, by }));
/** Тело отметки: подпись отзыва, о ком он и подпись одноразового ключа роли (автора отзыва), связывающая отзыв с by. */
export interface ReviewClaimBody { review: string; subject: Did; proof: string }
/** Отметка «этот анонимный отзыв — мой» для круга: подписывает тот же одноразовый ключ роли, что подписал отзыв. */
export function reviewClaim(review: SignedRecord, roleKey: KeyPair, by: Did): ReviewClaimBody {
  if (review.author !== roleKey.did) throw new Error('отзыв подписан другим ключом');
  return { review: review.sig, subject: (review.body as { subject: Did }).subject, proof: toB64u(signBytes(roleKey, claimBytes(review.sig, by))) };
}
/**
 * Проверить отметку из журнала by против самого отзыва: тот же ключ роли подписал и отзыв, и связь с by. Чужой отзыв
 * своим не назовёшь — ключа его роли нет.
 */
export function verifyReviewClaim(claim: unknown, by: Did, review: SignedRecord): boolean {
  const c = claim as Partial<ReviewClaimBody> | null;
  if (!c || c.review !== review.sig || typeof c.proof !== 'string') return false;
  try { return verifyBytes(review.author, fromB64u(c.proof), claimBytes(review.sig, by)); } catch { return false; }
}

// ---------- публикация и получение отзывов ----------
import { request } from './http.ts';
import { createEnvelope, type Channel } from './envelope.ts';
import type { Log } from './log.ts';

/**
 * Написать отзыв в свой журнал. cert — справка сети о закрытии; link — то, чем тот, о ком отзыв,
 * связал себя с ключом роли (его котировка или предложение); authorKey — наш ключ нашей роли в сделке.
 */
export async function writeReview(log: Log, input: { cert: ClosureCert; role: string; subject: Did; rating: number; text: string; link: Quote | Offer; author: { role: string; key: KeyPair }; person?: Json }): Promise<SignedRecord> {
  const agreement = input.cert.closure.agreement;
  const sig = toB64u(signBytes(input.author.key, authorBytes({ agreement, author: log.author, subject: input.subject, role: input.role })));
  const body = { subject: input.subject, role: input.role, agreement, rating: input.rating, text: input.text, closure: input.cert, link: input.link, author_proof: { role: input.author.role, sig }, ...(input.person ? { person: input.person } : {}) } as unknown as Json;
  return log.append({ type: RT_REVIEW, body });
}

/**
 * Анонимный отзыв (spec 07 §Анонимный отзыв): запись подписана одноразовым ключом нашей роли в сделке, а не нашим did, и
 * в наш журнал не пишется. Отзывы о разных сделках подписаны разными ключами — их не связать между собой и с нами.
 * Пересмотр — следующая запись того же ключа (prev — прежняя).
 */
export function signAnonReview(input: { cert: ClosureCert; role: string; subject: Did; rating: number; text: string; link: Quote | Offer | DealKeyBinding; author: { role: string; key: KeyPair }; person?: Json }, prev?: SignedRecord): SignedRecord {
  const agreement = input.cert.closure.agreement, k = input.author.key;
  // котировка и предложение называют автора: в анонимном отзыве — только привязка ключа сделки
  const link = 'deal_key' in input.link ? input.link : 'issuer' in input.link ? dealKeyBinding(input.link) : null;
  if (!link) throw new Error('анонимный отзыв: нужна привязка ключа сделки той стороны (котировка с deal_key_proof)');
  const sig = toB64u(signBytes(k, authorBytes({ agreement, author: k.did, subject: input.subject, role: input.role })));
  const body = { subject: input.subject, role: input.role, agreement, rating: input.rating, text: input.text, closure: input.cert, link, author_proof: { role: input.author.role, sig }, ...(input.person ? { person: input.person } : {}) } as unknown as Json;
  return signRecord(k, { seq: prev ? prev.seq + 1 : 0, prev: prev ? recordId(prev) : null, type: RT_REVIEW, body });
}

/** Отправить копию отзыва индексатору (оригинал — в журнале автора). */
export const sendReview = async (ch: Channel, keys: KeyPair, indexer: Did, record: SignedRecord) =>
  (await request(ch, keys, createEnvelope(keys, { to: indexer, type: MT_INDEXER_REVIEW, body: { record } as unknown as Json }), MT_INDEXER_REVIEW_LIST)).body;

/** Отзывы о участнике, собранные индексатором. Проверять их — дело того, кто запросил. */
export const fetchReviews = async (ch: Channel, keys: KeyPair, indexer: Did, subject: Did): Promise<SignedRecord[]> =>
  ((await request(ch, keys, createEnvelope(keys, { to: indexer, type: MT_INDEXER_REVIEWS, body: { subject } }), MT_INDEXER_REVIEW_LIST)).body as unknown as { reviews: SignedRecord[] }).reviews ?? [];

import { subscribeStream, type StreamSubscription } from './ws.ts';
/** Подписаться на отзывы об участнике у индексатора: прошлые сразу, новые — по событию. Проверять — дело подписчика. */
export function watchReviews(url: string, keys: KeyPair, indexer: Did, subject: Did, onReviews: (r: SignedRecord[]) => void, o: { onClose?: () => void; onError?: (e: Error) => void } = {}): StreamSubscription {
  return subscribeStream(url, keys, indexer, MT_INDEXER_REVIEWS_WATCH, { subject }, {
    onEvent: env => { if (env.type === MT_INDEXER_REVIEWS_PUSH) onReviews(((env.body as { reviews?: SignedRecord[] } | null)?.reviews ?? [])); },
    ...(o.onClose ? { onClose: o.onClose } : {}), ...(o.onError ? { onError: o.onError } : {}),
  });
}
