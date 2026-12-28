import { describe, expect, test } from 'bun:test';
import { namesAmount, cosignedSumsErrors, sumsAbout, generateKeyPair, createOffer, offerId, signFact, verifyFact, planErrors, evalCond, payoutAmount, planTotal,
  type EscrowPlan, type ReceivedFact, type Cond } from '../src/index.ts';

const a = generateKeyPair(), b = generateKeyPair(), c = generateKeyPair();
const roles = { client: a.did, maker: b.did, courier: c.did };
const offer = createOffer(a, { profile: 'demo/v0', roles, terms: {}, ttlMs: 60_000 });
const id = offerId(offer);
const H = 3600_000;

const plan: EscrowPlan = { mode: 'escrow', ledger: generateKeyPair().did, payer: 'client', currency: 'XTS',
  payouts: [
    { to: 'maker', cap: 1000, amount_from: { fact: 'made', by: 'maker', field: 'amount' },
      release: { any: [{ fact: 'got', by: 'client' }, { all: [{ after: { fact: 'brought', by: 'courier', ms: 24 * H } }, { not: { fact: 'complaint', by: 'client' } }] }] } },
    { to: 'courier', cap: 100, release: { fact: 'got', by: 'client' } },
  ],
  refund_all: { all: [{ deadline: { ms: 48 * H } }, { not: { fact: 'made', by: 'maker' } }] } };

const rf = (k: typeof a, role: string, event: string, at: number, data: object | null = null): ReceivedFact =>
  ({ fact: signFact(k, { agreement: id, role, event, data: data as never }), received_at: at });

describe('выбор арбитра', () => {
  test('общий список и жребий по данным сделки: одинаково у всех сторон', async () => {
    const { pickArbiter, commonArbiters } = await import('../src/index.ts');
    const [x, y, z] = [generateKeyPair().did, generateKeyPair().did, generateKeyPair().did];
    expect(commonArbiters([x, y, z], [z, y], [y, z, x])).toEqual([y, z]);
    expect(commonArbiters([x], [y])).toEqual([]);
    const p = pickArbiter([y, z], 'seed-1');
    expect(p).toBe(pickArbiter([z, y], 'seed-1'));     // порядок списка не важен
    expect([y, z]).toContain(p!);
    expect(pickArbiter([], 's')).toBeNull();
  });
  test('тариф и потолок платы', async () => {
    const { tariffFee, tariffBracket, tariffErrors, percentFee, withinCap } = await import('../src/index.ts');
    const t = { currency: 'XTS', brackets: [{ upto: 100000, fee: 2000 }, { upto: 1000000, fee: 15000 }, { upto: 10000000, fee: 80000 }] };
    expect(tariffErrors(t)).toEqual([]);
    expect(tariffFee(t, 1)).toBe(2000);
    expect(tariffFee(t, 100000)).toBe(2000);          // граница — в своей корзине
    expect(tariffFee(t, 100001)).toBe(15000);
    expect(tariffFee(t, 300000)).toBe(tariffFee(t, 999999));   // разные суммы одной корзины — одна плата
    expect(tariffBracket(t, 3000000)).toEqual({ from: 1000000, upto: 10000000, fee: 80000 });
    expect(tariffFee(t, 10000001)).toBeNull();        // выше тарифа — арбитр не берётся
    expect(tariffFee({ ...t, brackets: [...t.brackets, { upto: null, fee: 200000 }] }, 1e12)).toBe(200000);
    expect(tariffErrors({ currency: 'XTS', brackets: [{ upto: 100000, fee: 2000 }, { upto: 150000, fee: 3000 }] }).join()).toMatch(/выдаёт сумму/);
    expect(tariffErrors({ currency: 'XTS', brackets: [{ upto: 100000, fee: 5000 }, { upto: 1000000, fee: 3000 }] }).join()).toMatch(/не убывает/);
    expect(tariffErrors({ currency: 'XTS', brackets: [{ upto: null, fee: 1 }, { upto: 10, fee: 2 }] }).join()).toMatch(/только у последней/);
    expect(tariffErrors({ currency: 'XTS', brackets: [] }).length).toBe(1);
    expect(percentFee({ bp: 200, min: 10000, max: 200000, currency: 'XTS' }, 3000000)).toBe(60000);
    const { arbiterQuoteFee } = await import('../src/index.ts');
    const q = (fee: number, tariff: unknown = t) => ({ terms: { fee: { amount: fee, currency: 'XTS' }, tariff } });
    expect(arbiterQuoteFee(q(15000))).toBe(15000);
    expect(arbiterQuoteFee(q(15000), 500000)).toBe(15000);              // покупатель знает сумму — корзина сходится
    expect(arbiterQuoteFee(q(15000), 50000)).toBe(Infinity);            // плата не по корзине суммы
    expect(arbiterQuoteFee(q(12345))).toBe(Infinity);                   // платы нет среди корзин
    expect(arbiterQuoteFee(q(3000, { currency: 'XTS', brackets: [{ upto: 100000, fee: 2000 }, { upto: 120000, fee: 3000 }] }))).toBe(Infinity); // узкие корзины
    expect(arbiterQuoteFee({ terms: { fee: { amount: 2000, currency: 'XTS' } } })).toBe(Infinity);   // без тарифа
    expect(withinCap(60000, 3000000, { bp: 500, max: 100000 })).toBe(true);
    expect(withinCap(60000, 1000000, { bp: 500, max: 100000 })).toBe(false); // 6% > 5%
    expect(withinCap(150000, 9000000, { bp: 500, max: 100000 })).toBe(false); // больше max
  });
});

describe('факты', () => {
  test('подпись и роль', () => {
    const f = signFact(b, { agreement: id, role: 'maker', event: 'made', data: { amount: 900 } });
    expect(verifyFact(f, offer, id)).toEqual([]);
    expect(verifyFact({ ...f, data: { amount: 1 } }, offer, id)[0]).toMatch(/подпись/);
    expect(verifyFact(signFact(b, { agreement: id, role: 'client', event: 'got' }), offer, id)[0]).toMatch(/роль/);
    expect(verifyFact(f, offer, ('sha256:' + '0'.repeat(64)) as never)[0]).toMatch(/другом/);
  });
});

describe('план эскроу', () => {
  test('проверка плана', () => {
    expect(planErrors(plan, offer)).toEqual([]);
    expect(planTotal(plan)).toBe(1100);
    expect(planErrors({ ...plan, payer: 'boss' }, offer).join()).toMatch(/payer/);
    expect(planErrors({ ...plan, refund_all: { fact: 'x', by: 'nobody' } }, offer).join()).toMatch(/роль/);
    expect(planErrors({ ...plan, refund_all: { magic: 1 } as unknown as Cond }, offer).join()).toMatch(/неизвестное/);
  });

  test('условия во времени', () => {
    const t0 = 0;
    const brought = rf(c, 'courier', 'brought', 10 * H);
    const r = plan.payouts[0]!.release;
    expect(evalCond(r, [brought], t0, 20 * H)).toBe(false);          // сутки ещё не прошли
    expect(evalCond(r, [brought], t0, 34 * H)).toBe(true);           // прошли, жалоб нет
    expect(evalCond(r, [brought, rf(a, 'client', 'complaint', 11 * H)], t0, 40 * H)).toBe(false);  // жалоба блокирует автоматическую выплату
    expect(evalCond(r, [brought, rf(a, 'client', 'complaint', 11 * H), rf(a, 'client', 'got', 12 * H)], t0, 13 * H)).toBe(true); // но клиент сам может подтвердить
    expect(evalCond(plan.refund_all, [], t0, 49 * H)).toBe(true);
    expect(evalCond(plan.refund_all, [rf(b, 'maker', 'made', H)], t0, 49 * H)).toBe(false);
  });

  test('сумма из списка источников: действует первый, чей факт есть', () => {
    const po = { to: 'maker', cap: 1000, amount_from: [{ fact: 'ruling', by: 'client', field: 'maker' }, { fact: 'made', by: 'maker', field: 'amount' }], release: { fact: 'got', by: 'client' } };
    expect(planErrors({ ...plan, payouts: [po] }, offer)).toEqual([]);
    expect(payoutAmount(po, [rf(b, 'maker', 'made', 0, { amount: 900 })])).toBe(900);
    expect(payoutAmount(po, [rf(b, 'maker', 'made', 0, { amount: 900 }), rf(a, 'client', 'ruling', 1, { maker: 300 })])).toBe(300);
    expect(payoutAmount(po, [rf(a, 'client', 'ruling', 1, { maker: 0 })])).toBe(0);
  });

  test('сумма из факта, не больше cap', () => {
    const po = plan.payouts[0]!;
    expect(payoutAmount(po, [])).toBe(1000);
    expect(payoutAmount(po, [rf(b, 'maker', 'made', 0, { amount: 870 })])).toBe(870);
    expect(payoutAmount(po, [rf(b, 'maker', 'made', 0, { amount: 5000 })])).toBe(1000);
    expect(payoutAmount(po, [rf(b, 'maker', 'made', 0, { amount: 100 }), rf(b, 'maker', 'made', 1, { amount: 900 })])).toBe(100);   // названное один раз не меняется (ADR 0106)
  });
});

test('подтверждение встречи покрывает акт вместе с суммами (ADR 0107)', () => {
  const plan = { payouts: [{ to: 'maker', cap: 10, amount_from: { fact: 'made', by: 'maker', field: 'amount' }, release: { fact: 'got', by: 'client' } }] };
  const f = (amount: number, about: string) => ({ event: 'made', role: 'maker', data: { act: 'sha256:a', amount, about } });
  expect(namesAmount(plan, { event: 'made', role: 'client' })).toBe(false);
  expect(cosignedSumsErrors(plan, f(5, sumsAbout('sha256:a', { amount: 5 })))).toEqual([]);
  expect(cosignedSumsErrors(plan, f(9, sumsAbout('sha256:a', { amount: 5 })))).toHaveLength(1);   // акт на 5, в факте 9
  expect(cosignedSumsErrors(plan, f(5, 'sha256:a'))).toHaveLength(1);                             // подписан один акт, без суммы
});
