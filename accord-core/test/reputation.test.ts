import { describe, expect, test } from 'bun:test';
import { generateKeyPair, signRecord, signQuote, signChainClosure, verifyClosureCert, verifyReview, computeReputation, signBytes, toB64u, concat, utf8, canonicalBytes,
  RT_REVIEW, REVIEW_AUTHOR_DOMAIN, type ChainClosure, type ClosureCert, type KeyPair, type Did } from '../src/index.ts';

// network: 4 validators (3 signatures are needed); parties: a did and one-time deal keys
const vals = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
const chain = generateKeyPair().did;
const trusted = [{ chain, validators: vals.map(v => v.did) }];
const buyer = generateKeyPair(), seller = generateKeyPair(), arbiter = generateKeyPair(), stranger = generateKeyPair();
const H = (n: number) => ('sha256:' + String(n).padStart(64, '0')) as `sha256:${string}`;
interface Deal { cert: ClosureCert; keys: Record<string, KeyPair>; quotes: Record<string, ReturnType<typeof signQuote>> }
function deal(n: number, extra: Partial<ChainClosure> = {}, signers = 3): Deal {
  const keys = { buyer: generateKeyPair(), seller: generateKeyPair(), arbiter: generateKeyPair() };
  const closure: ChainClosure = { v: 1, chain, agreement: H(n), keys: Object.fromEntries(Object.entries(keys).map(([r, k]) => [r, k.did])) as Record<string, Did>,
    refunded: false, disputed: false, ruled: false, settled_by_agreement: false, forfeit: [], closed_at: 1, ...extra };
  // the parties' quotes with the deal key — signed by themselves
  const quotes = { seller: signQuote(seller, { to: buyer.did, profile: 'x', request: null, terms: { deal_key: keys.seller.did }, ttlMs: 60_000 }),
    arbiter: signQuote(arbiter, { to: buyer.did, profile: 'x', request: null, terms: { deal_key: keys.arbiter.did }, ttlMs: 60_000 }) };
  return { cert: { closure, sigs: vals.slice(0, signers).map(v => signChainClosure(v, closure)) }, keys, quotes };
}
let seq = 0;
function review(author: KeyPair, d: Deal, subject: Did, role: string, rating: number, o: { authorRole?: string; authorKey?: KeyPair; link?: unknown } = {}) {
  const authorRole = o.authorRole ?? (author === seller ? 'seller' : 'buyer');
  const key = o.authorKey ?? d.keys[authorRole]!;
  const sig = toB64u(signBytes(key, concat(utf8(REVIEW_AUTHOR_DOMAIN), canonicalBytes({ agreement: d.cert.closure.agreement, author: author.did, subject, role }))));
  return signRecord(author, { seq: seq++, prev: seq > 1 ? H(999) : null, type: RT_REVIEW, body: { subject, role, agreement: d.cert.closure.agreement, rating, text: '…', closure: d.cert,
    link: o.link ?? d.quotes[role === 'arbiter' ? 'arbiter' : 'seller'], author_proof: { role: authorRole, sig } } as never });
}

describe('reviews and reputation', () => {
  test('closure certificate: more than 2/3 of the validators of a trusted network', () => {
    expect(verifyClosureCert(deal(1).cert, trusted).ok).toBe(true);
    expect(verifyClosureCert(deal(1, {}, 2).cert, trusted).ok).toBe(false);                 // 2 of 4 — too few
    expect(verifyClosureCert(deal(1).cert, [{ chain, validators: [stranger.did] }]).ok).toBe(false);
    const d = deal(1);
    expect(verifyClosureCert({ ...d.cert, closure: { ...d.cert.closure, refunded: true } }, trusted).ok).toBe(false);   // the outcome was substituted
  });

  test('a review without a real deal, not from a party, about a wrong role is not accepted', () => {
    const d = deal(1);
    expect(verifyReview(review(buyer, d, seller.did, 'seller', 5), trusted).ok).toBe(true);
    // an outsider: it has no role key
    expect(verifyReview(review(stranger, d, seller.did, 'seller', 1, { authorRole: 'buyer', authorKey: stranger }), trusted).ok).toBe(false);
    // wrong role: the shop's quote does not link it to the arbiter's key
    expect(verifyReview(review(buyer, d, seller.did, 'arbiter', 1, { link: d.quotes.seller }), trusted).ok).toBe(false);
    // someone else's quote: the shop did not link itself to this key
    expect(verifyReview(review(buyer, d, seller.did, 'seller', 1, { link: deal(2).quotes.seller }), trusted).ok).toBe(false);
    expect(verifyReview(review(seller, d, seller.did, 'seller', 5), trusted).ok).toBe(false);   // about oneself
    expect(verifyReview(review(buyer, deal(5, {}, 1), seller.did, 'seller', 5), trusted).ok).toBe(false);   // a certificate without the network's signatures
  });

  test('reputation: one deal — one vote per author (the latest review), shares of disputes and refunds', () => {
    const d1 = deal(1), d2 = deal(2, { disputed: true, ruled: true, forfeit: ['seller'] }), d3 = deal(3, { refunded: true });
    const rs = [
      review(buyer, d1, seller.did, 'seller', 2),
      review(buyer, d1, seller.did, 'seller', 4),            // revised — this one counts
      review(buyer, d2, seller.did, 'seller', 1),
      review(buyer, d3, seller.did, 'seller', 3),
      review(stranger, deal(4), seller.did, 'seller', 5, { authorRole: 'buyer', authorKey: stranger }),   // not a party — does not count
    ];
    const rep = computeReputation(seller.did, rs, { trustedChains: trusted });
    expect(rep.reviewed_deals).toBe(3);
    expect(rep.rating).toBe(2.67);
    expect(rep.disputed).toBeCloseTo(1 / 3);
    expect(rep.refunded).toBeCloseTo(1 / 3);
  });

  test('trust circle: the vote of an insider weighs more, the others count as before', () => {
    const [p1, p2] = [generateKeyPair(), generateKeyPair()];
    const rs = [review(buyer, deal(20), seller.did, 'seller', 1), review(p1, deal(21), seller.did, 'seller', 5, { authorRole: 'buyer' }), review(p2, deal(22), seller.did, 'seller', 5, { authorRole: 'buyer' })];
    const rep = computeReputation(seller.did, rs, { trustedChains: trusted, circle: { members: [buyer.did] } });
    expect(rep.rating).toBe(3.67);
    expect(rep.circle).toEqual({ reviews: 1, rating: 1, weighted_rating: 2.14, weight: 5 });   // (5·1 + 5 + 5) / 7
    expect(computeReputation(seller.did, rs, { trustedChains: trusted }).circle).toBeUndefined();
  });

  test('arbiter: how far its rulings favor the provider', () => {
    const rs = [10, 11, 12].map((n, i) => review(i === 1 ? seller : buyer, deal(n, { disputed: true, ruled: true, forfeit: ['buyer'] }), arbiter.did, 'arbiter', 3));
    const rep = computeReputation(arbiter.did, rs, { trustedChains: trusted });
    expect(rep.arbiter_executor_share).toBe(1);                       // always for the provider — a sign of bias
  });
});
