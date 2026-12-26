import { expect, test } from 'bun:test';
import { generateKeyPair, orderCommit, clearingPrice, clearCall, signCallResult, verifyCallResult, type CallOrder, type RevealedOrder } from '../src/index.ts';

const market = 'TEST-2026-12-16T10:00';
const mk = (deal: string, order: CallOrder, salt = deal + '-salt'): RevealedOrder => ({ deal, commit: orderCommit({ market, ...order, salt }), order, salt });

test('цена периода: наибольший объём, затем наименьший перекос', () => {
  const o: CallOrder[] = [
    { side: 'buy', qty: 10, limit: 105 }, { side: 'buy', qty: 10, limit: 100 }, { side: 'buy', qty: 10, limit: 95 },
    { side: 'sell', qty: 10, limit: 94 }, { side: 'sell', qty: 10, limit: 99 }, { side: 'sell', qty: 10, limit: 104 },
  ];
  // при 99 и 100: спрос 20, предложение 20 — объём 20 без перекоса; из равных — наименьшая
  expect(clearingPrice(o)).toEqual({ price: 99, volume: 20 });
  expect(clearingPrice([{ side: 'buy', qty: 5, limit: 90 }, { side: 'sell', qty: 5, limit: 91 }])).toBe(null);
});

test('распределение: лучшие пределы первыми, граница — частично; пары по очередям', () => {
  const orders = [mk('b1', { side: 'buy', qty: 30, limit: 110 }), mk('b2', { side: 'buy', qty: 20, limit: 100 }),
    mk('s1', { side: 'sell', qty: 25, limit: 90 }), mk('s2', { side: 'sell', qty: 15, limit: 100 }), mk('s3', { side: 'sell', qty: 50, limit: 120 })];
  const r = clearCall(market, orders);
  expect(r.price).toBe(100);
  expect(r.fills.reduce((s, f) => s + f.qty, 0)).toBe(40);
  // b1 целиком (30), b2 — остаток 10; продажи s1 и s2 целиком; s3 выше цены — нет
  expect(r.fills).toEqual([{ buy: 'b1', sell: 's1', qty: 25 }, { buy: 'b1', sell: 's2', qty: 5 }, { buy: 'b2', sell: 's2', qty: 10 }]);
  // не раскрыта или не сходится с отпечатком — не участвует
  const broken = [...orders.slice(0, 4), { ...orders[4]!, order: { side: 'sell' as const, qty: 50, limit: 80 } }, { deal: 'x', commit: 'sha256:00', order: null, salt: null }];
  expect(clearCall(market, broken)).toEqual(r);
});

test('итог: подпись, пересчёт, своя заявка', () => {
  const k = generateKeyPair(), other = generateKeyPair();
  const orders = [mk('b1', { side: 'buy', qty: 10, limit: 100 }), mk('s1', { side: 'sell', qty: 4, limit: 95 })];
  const res = signCallResult(k, { market, asset: 'US0378331005', currency: 'THB', orders });
  const v = verifyCallResult(res, { organizer: k.did, market, mine: { deal: 'b1', commit: orders[0]!.commit, order: orders[0]!.order! } });
  expect(v.ok && v.mine).toEqual({ qty: 4, fills: [{ buy: 'b1', sell: 's1', qty: 4 }] });
  expect(v.ok && v.result.price).toBe(100);
  expect(verifyCallResult(res, { organizer: other.did, market }).ok).toBe(false);
  // площадка подменила цену и переподписала — пересчёт не сходится
  const bad = signCallResult(k, { market, asset: 'US0378331005', currency: 'THB', orders });
  const forged = { ...bad, price: 95 };
  expect((verifyCallResult(forged, { organizer: k.did, market }) as { errors: string[] }).errors.join()).toMatch(/подпись|не сходятся/);
  // площадка выкинула заявку участника
  const dropped = signCallResult(k, { market, asset: 'US0378331005', currency: 'THB', orders: orders.slice(1) });
  expect((verifyCallResult(dropped, { organizer: k.did, market, mine: { deal: 'b1', commit: orders[0]!.commit, order: orders[0]!.order! } }) as { errors: string[] }).errors).toContain('моей заявки нет в итоге');
});
