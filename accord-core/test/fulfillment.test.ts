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

describe('choosing an arbiter', () => {
  test('the arbiter\'s seat: the same for all parties, only the eligible ones are in the lot', async () => {
    const { commonArbiters, eligibleArbiters, buildSeat, signQuote } = await import('../src/index.ts');
    const [x, y, z, me] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
    expect(commonArbiters([x.did, y.did, z.did], [z.did, y.did], [y.did, z.did, x.did])).toEqual([y.did, z.did]);
    const quote = (k: typeof x, fee: number) => signQuote(k, { to: me.did, profile: 'arbiter/v0', request: {}, ttlMs: 60_000, terms: { fee: { amount: fee, currency: 'XTS' }, tariff: { currency: 'XTS', brackets: [{ upto: null, fee }] }, deal_key: generateKeyPair().did } });
    const quotes = [quote(x, 100), quote(y, 300), quote(z, 900)], all = quotes.map(q => q.issuer);
    const e = eligibleArbiters({ lists: [all, all], caps: [{ bp: 500, max: 500 }], quotes: quotes.slice(0, 2) });
    expect(e.missing).toEqual([z.did]);
    const { eligible } = eligibleArbiters({ lists: [all, all], caps: [{ bp: 500, max: 500 }], quotes });
    expect(eligible).toEqual([x.did, y.did]);
    const mine = quotes.filter(q => eligible.includes(q.issuer)), address = (k: typeof x) => k.did;
    const s = buildSeat(mine, address), again = buildSeat([...mine].reverse(), address);
    expect(again.did).toBe(s.did);                      // the order of the quotes does not matter
    expect(s.fee).toEqual({ amount: 300, currency: 'XTS' });
    expect(s.draw.keys.length).toBe(2);
    expect(buildSeat(quotes, address).did).not.toBe(s.did);
    expect(() => buildSeat([], address)).toThrow();
  });
  test('tariff and fee cap', async () => {
    const { tariffFee, tariffBracket, tariffErrors, percentFee, withinCap } = await import('../src/index.ts');
    const t = { currency: 'XTS', brackets: [{ upto: 100000, fee: 2000 }, { upto: 1000000, fee: 15000 }, { upto: 10000000, fee: 80000 }] };
    expect(tariffErrors(t)).toEqual([]);
    expect(tariffFee(t, 1)).toBe(2000);
    expect(tariffFee(t, 100000)).toBe(2000);          // the bound belongs to its own bracket
    expect(tariffFee(t, 100001)).toBe(15000);
    expect(tariffFee(t, 300000)).toBe(tariffFee(t, 999999));   // different amounts of one bracket — one fee
    expect(tariffBracket(t, 3000000)).toEqual({ from: 1000000, upto: 10000000, fee: 80000 });
    expect(tariffFee(t, 10000001)).toBeNull();        // above the tariff — the arbiter does not take it
    expect(tariffFee({ ...t, brackets: [...t.brackets, { upto: null, fee: 200000 }] }, 1e12)).toBe(200000);
    expect(tariffErrors({ currency: 'XTS', brackets: [{ upto: 100000, fee: 2000 }, { upto: 150000, fee: 3000 }] }).join()).toMatch(/reveals the amount/);
    expect(tariffErrors({ currency: 'XTS', brackets: [{ upto: 100000, fee: 5000 }, { upto: 1000000, fee: 3000 }] }).join()).toMatch(/must not decrease/);
    expect(tariffErrors({ currency: 'XTS', brackets: [{ upto: null, fee: 1 }, { upto: 10, fee: 2 }] }).join()).toMatch(/only for the last/);
    expect(tariffErrors({ currency: 'XTS', brackets: [] }).length).toBe(1);
    expect(percentFee({ bp: 200, min: 10000, max: 200000, currency: 'XTS' }, 3000000)).toBe(60000);
    const { arbiterQuoteFee } = await import('../src/index.ts');
    const q = (fee: number, tariff: unknown = t) => ({ terms: { fee: { amount: fee, currency: 'XTS' }, tariff } });
    expect(arbiterQuoteFee(q(15000))).toBe(15000);
    expect(arbiterQuoteFee(q(15000), 500000)).toBe(15000);              // the buyer knows the amount — the bracket matches
    expect(arbiterQuoteFee(q(15000), 50000)).toBe(Infinity);            // the fee is not from the bracket of the amount
    expect(arbiterQuoteFee(q(12345))).toBe(Infinity);                   // the fee is not among the brackets
    expect(arbiterQuoteFee(q(3000, { currency: 'XTS', brackets: [{ upto: 100000, fee: 2000 }, { upto: 120000, fee: 3000 }] }))).toBe(Infinity); // narrow brackets
    expect(arbiterQuoteFee({ terms: { fee: { amount: 2000, currency: 'XTS' } } })).toBe(Infinity);   // no tariff
    expect(withinCap(60000, 3000000, { bp: 500, max: 100000 })).toBe(true);
    expect(withinCap(60000, 1000000, { bp: 500, max: 100000 })).toBe(false); // 6% > 5%
    expect(withinCap(150000, 9000000, { bp: 500, max: 100000 })).toBe(false); // more than max
  });
});

describe('facts', () => {
  test('signature and role', () => {
    const f = signFact(b, { agreement: id, role: 'maker', event: 'made', data: { amount: 900 } });
    expect(verifyFact(f, offer, id)).toEqual([]);
    expect(verifyFact({ ...f, data: { amount: 1 } }, offer, id)[0]).toMatch(/signature/);
    expect(verifyFact(signFact(b, { agreement: id, role: 'client', event: 'got' }), offer, id)[0]).toMatch(/role/);
    expect(verifyFact(f, offer, ('sha256:' + '0'.repeat(64)) as never)[0]).toMatch(/another/);
  });
});

describe('escrow plan', () => {
  test('checking the plan', () => {
    expect(planErrors(plan, offer)).toEqual([]);
    expect(planTotal(plan)).toBe(1100);
    expect(planErrors({ ...plan, payer: 'boss' }, offer).join()).toMatch(/payer/);
    // a condition on another payout: only an earlier one, so there are no loops
    const on = (n: number): Cond => ({ payout: { n, is: 'released' } }), p0 = plan.payouts[0]!;
    expect(planErrors({ ...plan, payouts: [p0, { ...p0, cancel: on(0) }] }, offer)).toEqual([]);
    expect(planErrors({ ...plan, payouts: [p0, { ...p0, cancel: on(1) }] }, offer).join()).toMatch(/earlier payout/);
    expect(planErrors({ ...plan, refund_all: on(0) }, offer).join()).toMatch(/earlier payout/);
    expect(planErrors({ ...plan, payouts: Array.from({ length: 41 }, () => p0) }, offer).join()).toMatch(/no more than 40/);
    expect([evalCond(on(0), [], 0, 0, [], {}, undefined, () => 'released'), evalCond(on(0), [], 0, 0, [], {}, undefined, () => 'cancelled'), evalCond(on(0), [], 0, 0)]).toEqual([true, false, false]);
    expect(planErrors({ ...plan, refund_all: { fact: 'x', by: 'nobody' } }, offer).join()).toMatch(/role/);
    expect(planErrors({ ...plan, refund_all: { magic: 1 } as unknown as Cond }, offer).join()).toMatch(/unknown/);
  });

  test('conditions over time', () => {
    const t0 = 0;
    const brought = rf(c, 'courier', 'brought', 10 * H);
    const r = plan.payouts[0]!.release;
    expect(evalCond(r, [brought], t0, 20 * H)).toBe(false);          // a day has not passed yet
    expect(evalCond(r, [brought], t0, 34 * H)).toBe(true);           // passed, no complaints
    expect(evalCond(r, [brought, rf(a, 'client', 'complaint', 11 * H)], t0, 40 * H)).toBe(false);  // a complaint blocks the automatic payout
    expect(evalCond(r, [brought, rf(a, 'client', 'complaint', 11 * H), rf(a, 'client', 'got', 12 * H)], t0, 13 * H)).toBe(true); // but the client can confirm it themselves
    expect(evalCond(plan.refund_all, [], t0, 49 * H)).toBe(true);
    expect(evalCond(plan.refund_all, [rf(b, 'maker', 'made', H)], t0, 49 * H)).toBe(false);
  });

  test('amount from a list of sources: the first one whose fact exists applies', () => {
    const po = { to: 'maker', cap: 1000, amount_from: [{ fact: 'ruling', by: 'client', field: 'maker' }, { fact: 'made', by: 'maker', field: 'amount' }], release: { fact: 'got', by: 'client' } };
    expect(planErrors({ ...plan, payouts: [po] }, offer)).toEqual([]);
    expect(payoutAmount(po, [rf(b, 'maker', 'made', 0, { amount: 900 })])).toBe(900);
    expect(payoutAmount(po, [rf(b, 'maker', 'made', 0, { amount: 900 }), rf(a, 'client', 'ruling', 1, { maker: 300 })])).toBe(300);
    expect(payoutAmount(po, [rf(a, 'client', 'ruling', 1, { maker: 0 })])).toBe(0);
  });

  test('amount from a fact, at most cap', () => {
    const po = plan.payouts[0]!;
    expect(payoutAmount(po, [])).toBe(1000);
    expect(payoutAmount(po, [rf(b, 'maker', 'made', 0, { amount: 870 })])).toBe(870);
    expect(payoutAmount(po, [rf(b, 'maker', 'made', 0, { amount: 5000 })])).toBe(1000);
    expect(payoutAmount(po, [rf(b, 'maker', 'made', 0, { amount: 100 }), rf(b, 'maker', 'made', 1, { amount: 900 })])).toBe(100);   // once named, it does not change (ADR 0106)
  });
});

test('the meeting proof covers the act together with the amounts (ADR 0107)', () => {
  const plan = { payouts: [{ to: 'maker', cap: 10, amount_from: { fact: 'made', by: 'maker', field: 'amount' }, release: { fact: 'got', by: 'client' } }] };
  const f = (amount: number, about: string) => ({ event: 'made', role: 'maker', data: { act: 'sha256:a', amount, about } });
  expect(namesAmount(plan, { event: 'made', role: 'client' })).toBe(false);
  expect(cosignedSumsErrors(plan, f(5, sumsAbout('sha256:a', { amount: 5 })))).toEqual([]);
  expect(cosignedSumsErrors(plan, f(9, sumsAbout('sha256:a', { amount: 5 })))).toHaveLength(1);   // an act for 5, the fact has 9
  expect(cosignedSumsErrors(plan, f(5, 'sha256:a'))).toHaveLength(1);                             // only the act is signed, without the amount
});
