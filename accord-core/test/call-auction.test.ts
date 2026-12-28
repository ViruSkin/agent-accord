import { expect, test } from 'bun:test';
import { canonicalString, type Json, generateKeyPair, orderCommit, clearingPrice, clearCall, signCallResult, verifyCallResult, type CallOrder, type RevealedOrder } from '../src/index.ts';

const market = 'TEST-2026-12-16T10:00';
const mk = (deal: string, order: CallOrder, salt = deal + '-salt'): RevealedOrder => ({ deal, commit: orderCommit({ market, ...order, salt }), order, salt });

test('price of the period: the largest volume, then the smallest imbalance', () => {
  const o: CallOrder[] = [
    { side: 'buy', qty: 10, limit: 105 }, { side: 'buy', qty: 10, limit: 100 }, { side: 'buy', qty: 10, limit: 95 },
    { side: 'sell', qty: 10, limit: 94 }, { side: 'sell', qty: 10, limit: 99 }, { side: 'sell', qty: 10, limit: 104 },
  ];
  // at 99 and 100: demand 20, supply 20 — volume 20 without imbalance; among equals — the lowest
  expect(clearingPrice(o)).toEqual({ price: 99, volume: 20 });
  expect(clearingPrice([{ side: 'buy', qty: 5, limit: 90 }, { side: 'sell', qty: 5, limit: 91 }])).toBe(null);
});

test('allocation: best limits first, the margin partially; pairs by the queues', () => {
  const orders = [mk('b1', { side: 'buy', qty: 30, limit: 110 }), mk('b2', { side: 'buy', qty: 20, limit: 100 }),
    mk('s1', { side: 'sell', qty: 25, limit: 90 }), mk('s2', { side: 'sell', qty: 15, limit: 100 }), mk('s3', { side: 'sell', qty: 50, limit: 120 })];
  const r = clearCall(market, orders);
  expect(r.price).toBe(100);
  expect(r.fills.reduce((s, f) => s + f.qty, 0)).toBe(40);
  // b1 in full (30), b2 — the remaining 10; sells s1 and s2 in full; s3 is above the price — no
  expect(r.fills).toEqual([{ buy: 'b1', sell: 's1', qty: 25 }, { buy: 'b1', sell: 's2', qty: 5 }, { buy: 'b2', sell: 's2', qty: 10 }]);
  // not revealed or does not match the commitment — does not take part
  const broken = [...orders.slice(0, 4), { ...orders[4]!, order: { side: 'sell' as const, qty: 50, limit: 80 } }, { deal: 'x', commit: 'sha256:00', order: null, salt: null }];
  expect(clearCall(market, broken)).toEqual(r);
});

test('result: signature, recomputation, own order', () => {
  const k = generateKeyPair(), other = generateKeyPair();
  const orders = [mk('b1', { side: 'buy', qty: 10, limit: 100 }), mk('s1', { side: 'sell', qty: 4, limit: 95 })];
  const res = signCallResult(k, { market, asset: 'US0378331005', currency: 'THB', orders });
  const v = verifyCallResult(res, { organizer: k.did, market, mine: { deal: 'b1', commit: orders[0]!.commit, order: orders[0]!.order! } });
  expect(v.ok && v.mine).toEqual({ qty: 4, fills: [{ buy: 'b1', sell: 's1', qty: 4 }] });
  expect(v.ok && v.result.price).toBe(100);
  // after a message or a sealed value the fields come in the canonical order: the same result
  expect(verifyCallResult(JSON.parse(canonicalString(res as unknown as Json)), { organizer: k.did, market, mine: { deal: 'b1', commit: orders[0]!.commit, order: orders[0]!.order! } }).ok).toBe(true);
  expect(verifyCallResult(res, { organizer: other.did, market }).ok).toBe(false);
  // the venue substituted the price and signed again — the recomputation does not match
  const bad = signCallResult(k, { market, asset: 'US0378331005', currency: 'THB', orders });
  const forged = { ...bad, price: 95 };
  expect((verifyCallResult(forged, { organizer: k.did, market }) as { errors: string[] }).errors.join()).toMatch(/signature|do not match/);
  // the venue dropped a participant's order
  const dropped = signCallResult(k, { market, asset: 'US0378331005', currency: 'THB', orders: orders.slice(1) });
  expect((verifyCallResult(dropped, { organizer: k.did, market, mine: { deal: 'b1', commit: orders[0]!.commit, order: orders[0]!.order! } }) as { errors: string[] }).errors).toContain('my order is missing from the result');
});
