import { describe, expect, test } from 'bun:test';
import { generateKeyPair, signRecord, signClosure, verifyClosure, verifyReview, computeReputation, RT_REVIEW, type Closure } from '../src/index.ts';

const ledger = generateKeyPair(), buyer = generateKeyPair(), seller = generateKeyPair(), arbiter = generateKeyPair(), stranger = generateKeyPair();
const H = (n: number) => ('sha256:' + String(n).padStart(64, '0')) as `sha256:${string}`;
const closure = (n: number, extra: Partial<Closure> = {}) => signClosure(ledger, { agreement: H(n), roles: { buyer: buyer.did, seller: seller.did, arbiter: arbiter.did },
  state: 'settled', disputed: false, ruled: false, settled_by_agreement: false, shares: { seller: 10000 }, closed_at: '2026-11-23T12:00:00Z', ...extra });
let seq = 0;
const review = (k: typeof buyer, c: Closure, subject: string, role: string, rating: number) =>
  signRecord(k, { seq: seq++, prev: seq > 1 ? H(999) : null, type: RT_REVIEW, body: { subject, role, agreement: c.agreement, rating, text: '…', closure: c } as never });

describe('отзывы и репутация', () => {
  test('справка леджера: подпись и доверие', () => {
    const c = closure(1);
    expect(verifyClosure(c, [ledger.did]).ok).toBe(true);
    expect(verifyClosure(c, [stranger.did]).ok).toBe(false);
    expect(verifyClosure({ ...c, state: 'refunded' }).ok).toBe(false);
  });

  test('отзыв без настоящей сделки или не от стороны — не принимается', () => {
    expect(verifyReview(review(buyer, closure(1), seller.did, 'seller', 5), [ledger.did]).ok).toBe(true);
    expect(verifyReview(review(stranger, closure(1), seller.did, 'seller', 1), [ledger.did]).ok).toBe(false);   // не сторона
    expect(verifyReview(review(buyer, closure(1), seller.did, 'carrier', 1), [ledger.did]).ok).toBe(false);    // не та роль
    expect(verifyReview(review(seller, closure(1), seller.did, 'seller', 5), [ledger.did]).ok).toBe(false);    // о себе
    const fake = signClosure(stranger, { agreement: H(5), roles: { buyer: buyer.did, seller: seller.did }, state: 'settled', disputed: false, ruled: false, settled_by_agreement: false, shares: {}, closed_at: 'x' });
    expect(verifyReview(review(buyer, fake, seller.did, 'seller', 5), [ledger.did]).ok).toBe(false);           // справка не того леджера
  });

  test('репутация: одна сделка — один голос автора (последний отзыв), доли споров и возвратов', () => {
    const rs = [
      review(buyer, closure(1), seller.did, 'seller', 2),
      review(buyer, closure(1), seller.did, 'seller', 4),            // пересмотрел — действует этот
      review(buyer, closure(2, { disputed: true, ruled: true, shares: { seller: 0 } }), seller.did, 'seller', 1),
      review(buyer, closure(3, { state: 'refunded', shares: { seller: 0 } }), seller.did, 'seller', 3),
      review(stranger, closure(4), seller.did, 'seller', 5),          // не сторона — не считается
    ];
    const rep = computeReputation(seller.did, rs, { trustedLedgers: [ledger.did] });
    expect(rep.reviewed_deals).toBe(3);
    expect(rep.rating).toBe(2.67);
    expect(rep.disputed).toBeCloseTo(1 / 3);
    expect(rep.refunded).toBeCloseTo(1 / 3);
  });

  test('арбитр: насколько его решения в пользу исполнителя', () => {
    const rs = [
      review(buyer, closure(10, { disputed: true, ruled: true, shares: { seller: 10000 } }), arbiter.did, 'arbiter', 2),
      review(seller, closure(11, { disputed: true, ruled: true, shares: { seller: 10000 } }), arbiter.did, 'arbiter', 5),
      review(buyer, closure(12, { disputed: true, ruled: true, shares: { seller: 10000 } }), arbiter.did, 'arbiter', 1),
    ];
    const rep = computeReputation(arbiter.did, rs, { trustedLedgers: [ledger.did] });
    expect(rep.arbiter_executor_share).toBe(1);                       // всегда за исполнителя — сигнал предвзятости
  });
});
