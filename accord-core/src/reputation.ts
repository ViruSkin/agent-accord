// Reviews and reputation. A review is a record in the author's journal, tied to a closed deal by an Accord Network
// certificate: the closing is signed by more than 2/3 of the validators. Everyone calculates reputation on their own.
// spec: 07
import { verifyRecord, signRecord, recordId, type SignedRecord } from './record.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyHistories, type KeyPair } from './identity.ts';
import { canonicalBytes, type HashId, type Json } from './canonical.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { verifyQuote, verifyDealKeyBinding, dealKeyBinding, type Quote, type DealKeyBinding } from './quote.ts';
import { verifyOffer, offerId, type Offer } from './agreement.ts';

export const RT_REVIEW = 'accord.review';
export const MT_INDEXER_REVIEW = 'indexer.review';
export const MT_INDEXER_REVIEWS = 'indexer.reviews';
export const MT_INDEXER_REVIEW_LIST = 'indexer.review_list';
/** Subscription to reviews about a participant (spec 07): past ones at once, new ones at the moment the indexer accepts them. */
export const MT_INDEXER_REVIEWS_WATCH = 'indexer.reviews.watch';
export const MT_INDEXER_REVIEWS_PUSH = 'indexer.reviews.push';
/** Trust circle mark (spec 07 §Trust circle): "this anonymous review is mine"; a private record in the author's journal. */
export const RT_REVIEW_CLAIM = 'accord.review.claim';
/**
 * Hidden review (spec 07 §Hidden review, ADR 0064): the author proves a ticket in the tree of the one being reviewed
 * without naming the deal. Signed with a one-time key; the proof is verified in accord-chain (verifyHiddenReview).
 */
export const RT_REVIEW_HIDDEN = 'accord.review.hidden';
export const REVIEW_CLAIM_DOMAIN = 'accord/review-claim/v1\n';

// ---------- certificate of a deal closed in the Accord Network ----------

/** Closing of a private escrow in the network: roles are one-time deal keys, there are no amounts. */
export interface ChainClosure {
  v: 1;
  /** did of the network (genesis.ledger). */
  chain: Did;
  agreement: HashId;
  /** One-time keys of the deal's roles. */
  keys: Record<string, Did>;
  refunded: boolean;
  disputed: boolean;
  ruled: boolean;
  settled_by_agreement: boolean;
  /** Whose deposits went to pay the arbiter — the losing roles (from the ruling). */
  forfeit: string[];
  /** Losing roles that had not secured what they were ruled to pay (a claim, spec 06 §Claim). */
  unpaid?: string[];
  /** The key of the arbiter whose ruling was replaced on appeal (ADR 0164). */
  appealed?: Did;
  closed_at: number;
}
/** Certificate: the closing and signatures of the network's validators. */
export interface ClosureCert { closure: ChainClosure; sigs: { validator: Did; sig: string }[] }
/** A network we trust and its validators. */
export interface TrustedChain { chain: Did; validators: Did[] }

export const CHAIN_CLOSURE_DOMAIN = 'accord/closure/v1\n';
export const closureCertBytes = (c: ChainClosure) => concat(utf8(CHAIN_CLOSURE_DOMAIN), canonicalBytes(c as unknown as Json));
export const signChainClosure = (keys: KeyPair, c: ChainClosure) => ({ validator: keys.did, sig: toB64u(signBytes(keys, closureCertBytes(c))) });

/** Verification of a certificate: more than 2/3 of the validators of a trusted network signed this closing. */
export function verifyClosureCert(raw: unknown, trusted: TrustedChain[]): { ok: true; closure: ChainClosure } | { ok: false; errors: string[] } {
  const x = raw as ClosureCert;
  const c = x?.closure;
  if (!c || c.v !== 1 || !isDid(c.chain) || typeof c.agreement !== 'string' || !Number.isSafeInteger(c.closed_at) || !c.keys || typeof c.keys !== 'object' || !Array.isArray(x.sigs)) return { ok: false, errors: ['certificate: invalid format'] };
  const t = trusted.find(z => z.chain === c.chain);
  if (!t) return { ok: false, errors: ['certificate: the network is not trusted'] };
  const bytes = closureCertBytes(c);
  const ok = new Set<Did>();
  for (const s of x.sigs) {
    if (!t.validators.includes(s.validator) || ok.has(s.validator)) continue;
    try { if (verifyBytes(s.validator, fromB64u(s.sig), bytes, { at: c.closed_at })) ok.add(s.validator); } catch { /* */ }
  }
  if (ok.size < Math.floor(2 * t.validators.length / 3) + 1) return { ok: false, errors: ['certificate: too few validator signatures'] };
  return { ok: true, closure: c };
}

// ---------- review ----------

export interface ReviewBody {
  subject: Did;
  /** The role held by the one being reviewed (seller, carrier, arbiter…). */
  role: string;
  agreement: HashId;
  /** Rating 1–5. */
  rating: number;
  text: string;
  closure: ClosureCert;
  /**
   * How the one being reviewed linked itself to the key of its role: its quote with the deal key
   * (deal_key) or its offer (payment.keys). Signed by itself.
   */
  link: Quote | Offer | DealKeyBinding;
  /** The author was a party to the deal: a signature with the key of its role in this deal. */
  author_proof: { role: string; sig: string };
  /** A review of the respondent of a claim: the quote of the arbiter that ruled (spec 07 §Lost claims). */
  arbiter?: Quote;
  /** Person tag (spec 07 §Person's vote): one person — one vote about a participant. Verified by network-aware code (accord-chain). */
  person?: Json;
}

export const REVIEW_AUTHOR_DOMAIN = 'accord/review-author/v1\n';
const authorBytes = (o: { agreement: string; author: Did; subject: Did; role: string }) => concat(utf8(REVIEW_AUTHOR_DOMAIN), canonicalBytes({ agreement: o.agreement, author: o.author, subject: o.subject, role: o.role }));

/** Role key from the link: a quote (deal_key) or an offer (payment.keys[role]). null — the link is not valid. */
export function linkedRoleKey(link: unknown, subject: Did, role: string, agreement: string, o: KeyHistories = {}): Did | null {
  const l = link as Record<string, unknown> | null;
  if (!l || typeof l !== 'object') return null;
  // deal key binding (anonymous review): without the quote's addressee
  if ('deal_key' in l) { const b = verifyDealKeyBinding(l, o); return b && b.issuer === subject ? b.deal_key : null; }
  if ('issuer' in l) {
    const v = verifyQuote(l, o);
    if (!v.ok || v.quote.issuer !== subject) return null;
    const k = (v.quote.terms as { deal_key?: unknown } | null)?.deal_key;
    return isDid(k) ? k : null;
  }
  const v = verifyOffer(l, o);
  if (!v.ok || v.offer.author !== subject || offerId(v.offer) !== agreement) return null;
  const k = ((v.offer.terms as { payment?: { keys?: Record<string, unknown> } } | null)?.payment?.keys ?? {})[role];
  return isDid(k) ? k : null;
}

/** The role of the side a claim is made against (spec 06 §Claim). It does not sign the claim, so the review must show that it had agreed to the arbiter. */
export const RESPONDENT_ROLE = 'respondent';
function claimErrors(b: ReviewBody, cl: ChainClosure): string[] {
  const q = verifyQuote(b.arbiter), theirs = (b.link as { terms?: { arbiters?: unknown } } | null)?.terms?.arbiters;
  if (!cl.ruled) return ['a claim without a ruling says nothing about the respondent'];
  if (!q.ok || q.quote.profile !== 'arbiter/v0' || (q.quote.terms as { deal_key?: unknown } | null)?.deal_key !== cl.keys.arbiter) return ['arbiter: the quote of the arbiter that ruled'];
  return Array.isArray(theirs) && theirs.includes(q.quote.issuer) ? [] : ['the respondent did not agree to this arbiter'];
}

/**
 * Verification of a review: the author's signature; the certificate is signed by validators of a trusted network and is
 * about the same deal; the one being reviewed linked itself to the key of this role; the author is a party to this deal
 * (signature with the key of its role) and not writing about itself.
 */
export function verifyReview(r: unknown, trusted: TrustedChain[] = []): { ok: true; review: SignedRecord; body: ReviewBody; closure: ChainClosure; anonymous: boolean } | { ok: false; errors: string[] } {
  const v = verifyRecord(r);
  if (!v.ok) return v;
  const rec = r as SignedRecord;
  if (rec.type !== RT_REVIEW) return { ok: false, errors: ['not a review'] };
  const b = rec.body as unknown as ReviewBody;
  if (!b || !isDid(b.subject) || typeof b.role !== 'string' || typeof b.agreement !== 'string' || !Number.isSafeInteger(b.rating) || b.rating < 1 || b.rating > 5 || typeof b.text !== 'string' || !b.author_proof)
    return { ok: false, errors: ['review: { subject, role, agreement, rating 1–5, text, closure, link, author_proof }'] };
  const c = verifyClosureCert(b.closure, trusted);
  if (!c.ok) return c;
  const cl = c.closure;
  if (cl.agreement !== b.agreement) return { ok: false, errors: ['the certificate is about another deal'] };
  const key = linkedRoleKey(b.link, b.subject, b.role, b.agreement);
  if (!key || cl.keys[b.role] !== key) return { ok: false, errors: ['the subject did not hold this role in this deal'] };
  if (rec.author === b.subject) return { ok: false, errors: ['a review about oneself'] };
  if (b.role === RESPONDENT_ROLE) { const e = claimErrors(b, cl); if (e.length) return { ok: false, errors: e }; }
  const ak = cl.keys[b.author_proof.role];
  let sig: Uint8Array;
  try { sig = fromB64u(b.author_proof.sig); } catch { return { ok: false, errors: ['author: signature'] }; }
  if (!ak || ak === key || !verifyBytes(ak, sig, authorBytes({ agreement: b.agreement, author: rec.author, subject: b.subject, role: b.role }), { live: true }))
    return { ok: false, errors: ['the review author was not a party to the deal'] };
  // anonymous review (spec 07 §Anonymous review): the record's author is the one-time key of its role in this deal
  return { ok: true, review: rec, body: b, closure: cl, anonymous: rec.author === ak };
}

export interface Reputation {
  subject: Did;
  /** Different people among the authors (by person tags); null — the tags were not checked. */
  people: number | null;
  /** Average rating: one person — one vote (their latest review about the participant). */
  people_rating: number | null;
  /** Deals with reviews (one per deal and author — the latest review counts). */
  reviewed_deals: number;
  rating: number | null;
  /** Shares (0–1) among deals that have reviews. */
  disputed: number;
  refunded: number;
  ruled: number;
  /** Claims after closed deals that were ruled on (spec 07 §Lost claims): how many, lost by the participant, lost and not paid. */
  claims: { ruled: number; lost: number; unpaid: number };
  /** For an arbiter: the share of ruled cases where no provider (seller/carrier) lost. 1 — always for the provider, 0 — always against. */
  arbiter_executor_share: number | null;
  by_role: Record<string, { deals: number; rating: number }>;
  /** The agent's trust circle (if passed): reviews by its people and a rating where their vote weighs weight. */
  circle?: { reviews: number; rating: number | null; weighted_rating: number | null; weight: number };
  /** Hidden reviews (if the agent passed verified ones): one ticket — one vote, the latest counts. The deal is not named. */
  hidden?: { reviews: number; rating: number | null };
}

/**
 * Reputation by reviews — the default calculation. An agent may calculate it its own way (its own formula,
 * weights and trusted networks): the protocol sets the format of reviews, not the formula.
 */
/**
 * aliases — other dids of the same participant that the agent itself linked to it by the reputation anchor (ADR 0012):
 * their reviews count as reviews about subject.
 */
/**
 * persons — verified person tags: signature of the review record → tag nf (accord-chain verifyReviewPerson). They give
 * one vote per person: however many deals there were among insiders, one person has one vote about a participant.
 */
export function computeReputation(subject: Did, reviews: unknown[], opts: { trustedChains?: TrustedChain[]; executorRoles?: string[]; aliases?: Did[]; persons?: Record<string, string>; circle?: CircleInput; hidden?: Record<string, string> } = {}): Reputation {
  const subjects = new Set<Did>([subject, ...(opts.aliases ?? [])]);
  const later = (a: SignedRecord, b: SignedRecord) => a.created_at > b.created_at || (a.created_at === b.created_at && a.seq > b.seq);
  const latest = new Map<string, { rec: SignedRecord; body: ReviewBody; closure: ChainClosure }>();
  for (const r of reviews) {
    const v = verifyReview(r, opts.trustedChains ?? []);
    if (!v.ok || !subjects.has(v.body.subject)) continue;
    // one party to the deal — one vote about this participant: a named and an anonymous review from one role are one
    // review, the latest counts
    const key = `${v.body.agreement} ${v.body.author_proof.role} ${v.body.subject}`;
    const prev = latest.get(key);
    if (!prev || later(v.review, prev.rec)) latest.set(key, { rec: v.review, body: v.body, closure: v.closure });
  }
  const all = [...latest.values()], list = all.filter(x => x.body.role !== RESPONDENT_ROLE);
  // a claim is not one more deal with a rating: what counts is the ruling
  const claims = [...new Map(all.filter(x => x.body.role === RESPONDENT_ROLE).map(x => [x.body.agreement, x.closure])).values()], lost = claims.filter(c => c.forfeit.includes(RESPONDENT_ROLE));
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
    by_role, claims: { ruled: claims.length, lost: lost.length, unpaid: lost.filter(c => c.unpaid?.includes(RESPONDENT_ROLE)).length },
    ...(opts.circle ? { circle: circleOf(list.map(x => ({ rec: x.rec, rating: x.body.rating })), opts.circle) } : {}),
    ...(opts.hidden ? { hidden: hiddenOf(reviews, subjects, opts.hidden, later) } : {}),
  };
}

/** Hidden reviews: verified ones (signature → ticket tag nf) about this participant; the latest counts per tag. */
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

// ---------- trust circle (spec 07 §Trust circle) ----------

/**
 * The agent's trust circle: people chosen by the person (members — their dids). claims — marks "this anonymous review
 * is mine" from their journals: review signature → did. A named review by someone in the circle is recognized by the
 * record's author. weight — how many times their vote outweighs a stranger's (5 by default). The protocol does not set
 * the formula — this is the default calculation.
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
/** Body of a mark: the review's signature, whom it is about and a signature with the one-time role key (the review's author) linking the review to by. */
export interface ReviewClaimBody { review: string; subject: Did; proof: string }
/** The mark "this anonymous review is mine" for the circle: signed with the same one-time role key that signed the review. */
export function reviewClaim(review: SignedRecord, roleKey: KeyPair, by: Did): ReviewClaimBody {
  if (review.author !== roleKey.did) throw new Error('the review is signed with another key');
  return { review: review.sig, subject: (review.body as { subject: Did }).subject, proof: toB64u(signBytes(roleKey, claimBytes(review.sig, by))) };
}
/**
 * Verify a mark from by's journal against the review itself: the same role key signed both the review and the link to
 * by. Nobody can claim someone else's review — they do not have the key of its role.
 */
export function verifyReviewClaim(claim: unknown, by: Did, review: SignedRecord): boolean {
  const c = claim as Partial<ReviewClaimBody> | null;
  if (!c || c.review !== review.sig || typeof c.proof !== 'string') return false;
  try { return verifyBytes(review.author, fromB64u(c.proof), claimBytes(review.sig, by), { live: true }); } catch { return false; }
}

// ---------- publishing and getting reviews ----------
import { request } from './http.ts';
import { createEnvelope, type Channel } from './envelope.ts';
import type { Log } from './log.ts';

/**
 * Write a review to one's own journal. cert — the network's closure certificate; link — how the one being reviewed
 * linked itself to the role key (its quote or offer); authorKey — our key of our role in the deal.
 */
export async function writeReview(log: Log, input: { cert: ClosureCert; role: string; subject: Did; rating: number; text: string; link: Quote | Offer; author: { role: string; key: KeyPair }; person?: Json; arbiter?: Quote }): Promise<SignedRecord> {
  const agreement = input.cert.closure.agreement;
  const sig = toB64u(signBytes(input.author.key, authorBytes({ agreement, author: log.author, subject: input.subject, role: input.role })));
  const body = { subject: input.subject, role: input.role, agreement, rating: input.rating, text: input.text, closure: input.cert, link: input.link, author_proof: { role: input.author.role, sig }, ...(input.person ? { person: input.person } : {}), ...(input.arbiter ? { arbiter: input.arbiter } : {}) } as unknown as Json;
  return log.append({ type: RT_REVIEW, body });
}

/**
 * Anonymous review (spec 07 §Anonymous review): the record is signed with the one-time key of our role in the deal, not
 * with our did, and is not written to our journal. Reviews about different deals are signed with different keys — they
 * cannot be linked to each other or to us. A revision is the next record of the same key (prev — the previous one).
 */
export function signAnonReview(input: { cert: ClosureCert; role: string; subject: Did; rating: number; text: string; link: Quote | Offer | DealKeyBinding; author: { role: string; key: KeyPair }; person?: Json }, prev?: SignedRecord): SignedRecord {
  const agreement = input.cert.closure.agreement, k = input.author.key;
  // a quote and an offer name the author: an anonymous review carries only the deal key binding
  const link = 'deal_key' in input.link ? input.link : 'issuer' in input.link ? dealKeyBinding(input.link) : null;
  if (!link) throw new Error('anonymous review: the deal key binding of the other party is required (a quote with deal_key_proof)');
  const sig = toB64u(signBytes(k, authorBytes({ agreement, author: k.did, subject: input.subject, role: input.role })));
  const body = { subject: input.subject, role: input.role, agreement, rating: input.rating, text: input.text, closure: input.cert, link, author_proof: { role: input.author.role, sig }, ...(input.person ? { person: input.person } : {}) } as unknown as Json;
  return signRecord(k, { seq: prev ? prev.seq + 1 : 0, prev: prev ? recordId(prev) : null, type: RT_REVIEW, body });
}

/** Send a copy of a review to an indexer (the original is in the author's journal). */
export const sendReview = async (ch: Channel, keys: KeyPair, indexer: Did, record: SignedRecord) =>
  (await request(ch, keys, createEnvelope(keys, { to: indexer, type: MT_INDEXER_REVIEW, body: { record } as unknown as Json }), MT_INDEXER_REVIEW_LIST)).body;

/** Reviews about a participant collected by an indexer. Verifying them is up to whoever asked. */
export async function fetchReviews(ch: Channel, keys: KeyPair, indexer: Did, subject: Did): Promise<SignedRecord[]> {
  const all: SignedRecord[] = [];
  for (let from = 0; ;) {
    const b = (await request(ch, keys, createEnvelope(keys, { to: indexer, type: MT_INDEXER_REVIEWS, body: { subject, from } }), MT_INDEXER_REVIEW_LIST)).body as { reviews?: SignedRecord[]; next?: number | null };
    all.push(...(b.reviews ?? []));
    if (!Number.isSafeInteger(b.next) || b.next! <= from || all.length >= MAX_REVIEWS) return all;
    from = b.next!;
  }
}
/** The most reviews we take from one indexer: its answers must not grow without end. */
const MAX_REVIEWS = 10_000;

import { subscribeStream, type StreamSubscription } from './ws.ts';
/** Subscribe to reviews about a participant at an indexer: past ones at once, new ones by event. Verifying is up to the subscriber. */
export function watchReviews(url: string, keys: KeyPair, indexer: Did, subject: Did, onReviews: (r: SignedRecord[]) => void, o: { onClose?: () => void; onError?: (e: Error) => void } = {}): StreamSubscription {
  return subscribeStream(url, keys, indexer, MT_INDEXER_REVIEWS_WATCH, { subject }, {
    keep: true,
    onEvent: env => { if (env.type === MT_INDEXER_REVIEWS_PUSH) onReviews(((env.body as { reviews?: SignedRecord[] } | null)?.reviews ?? [])); },
    ...(o.onClose ? { onClose: o.onClose } : {}), ...(o.onError ? { onError: o.onError } : {}),
  });
}
