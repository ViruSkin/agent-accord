// Wages (ADR 0123, profile payroll/v0): the pay of a period is locked at its start and comes by the network's clock; tax at the payout;
// a part in shares at the auction price; paid and unpaid leave; the end of the work with severance; a dispute; an employer without money.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(240_000);
import { generateKeyPair, signCallResult, orderCommit, type CallResult, type HashId } from '../../accord-core/src/index.ts';
import { shutdownZk, type Party } from '../../accord-chain/src/index.ts';
import type { Agent } from '../../accord-agent/src/index.ts';
import { quoteJob, signJob, claimPeriod, watchPay, stopPay, takeUnpaid, takeLeave, giveNotice, disputePay, job, type PeriodPay } from '../../accord-agent/examples/payroll/wages.ts';
import { payOf, priceErrors, type JobTerms } from '../../accord-node/examples/payroll/profile.ts';
import type { JobInput, Payroll } from '../../accord-node/examples/payroll/employer-payroll.ts';
import { startStocksWorld, CUR, type StocksWorld } from '../src/stocks-world.ts';

const A = 'TH0000AAA018', SALARY = 3_000_000, PRICE = 10_000, venue = generateKeyPair();
/** A signed result of an auction where the price came out as PRICE. */
const auction = (asset = A, now = new Date()): CallResult => {
  const market = `${asset}@test`, order = (side: 'buy' | 'sell') => { const o = { side, qty: 5, limit: PRICE }, salt = side; return { deal: side, commit: orderCommit({ market, ...o, salt }), order: o, salt }; };
  return signCallResult(venue, { market, asset, currency: CUR, orders: [order('buy'), order('sell')], now });
};
const jobOf = (x: Partial<JobInput> = {}): JobInput => ({ position: 'Cook', from: new Date().toISOString(), period_ms: 45_000, salary: { amount: SALARY, currency: CUR }, advance_bp: 4_000,
  leave_days: 24, periods_per_year: 12, period_days: 30, notice_periods: 1, severance_periods: 2, shares: { asset: A, venue: venue.did, max_bp: 2_000, price_age_ms: 86_400_000 }, ...x });
const net = (gross: number) => gross - Math.floor(gross / 10);
const bal = (p: Party, c = CUR) => p.wallet.balance(c);
async function balanceIs(p: Party, v: number, c = CUR) { await Promise.race([p.wallet.waitUntil(() => bal(p, c) === v), Bun.sleep(60_000)]); expect(bal(p, c)).toBe(v); }

let w: StocksWorld, e: { payroll: Payroll; url: string }, poor: typeof e;
beforeAll(async () => {
  w = await startStocksWorld({ dir: new URL('../.test-data/payroll/', import.meta.url).pathname, assets: [A], tax_bp: 1_000 });
  e = await w.addEmployer('Andaman Kitchen', { money: 100_000_000, shares: { [A]: 1_000 }, price: () => auction() });
  poor = await w.addEmployer('Empty Pockets', { money: 1_000 });
}, 240_000);
afterAll(async () => { w?.stop(); await shutdownZk(); });

async function hire(a: Agent, at: typeof e, x: Partial<JobInput> = {}, shares_bp = 0): Promise<HashId> {
  at.payroll.offer(a.did, jobOf(x));
  return signJob(a, await quoteJob(a, { did: at.payroll.did, url: at.url }), { chain: w.chain, shares_bp });
}
const claim = (a: Agent, id: HashId, k = 0) => claimPeriod(a, id, k, { arbiters: w.arbiters });

describe('wages', () => {
  test('the pay by the contract: whole shares, the final pay with leave and severance; an old, foreign or unsigned price does not pass', () => {
    const t = { ...jobOf(), salary: null } as JobTerms, salary = { amount: SALARY, currency: CUR };
    const p = payOf(t, { salary, period: 0, shares_bp: 1_050, leave_used: 0, bonus: 500, price: auction(), salt: '0x1' });
    expect([p.shares!.units, p.salary + p.advance + p.shares!.units * PRICE]).toEqual([31, SALARY + 500]);
    const end = (by: 'employee' | 'employer') => payOf(t, { salary, period: 5, shares_bp: 0, leave_used: 4, bonus: 0, ending: { by, at: '', period: 5 } });
    expect([end('employee').leave_paid, end('employee').severance]).toEqual([8 * 100_000, 0]);
    expect(end('employer').severance).toBe(2 * SALARY);
    const r = t.shares!;
    expect(priceErrors(r, CUR, auction())).toEqual([]);
    expect(priceErrors(r, CUR, { ...auction(), price: 1 }).length).toBeGreaterThan(0);
    expect(priceErrors({ ...r, venue: generateKeyPair().did }, CUR, auction()).length).toBeGreaterThan(0);
    expect(priceErrors(r, CUR, auction(A, new Date(Date.now() - 2 * 86_400_000)))).toEqual(['the price of the shares is out of date']);
    expect(priceErrors(r, 'USD', auction()).length).toBe(1);
  });

  test('several people at once: money and shares are locked at the start, the advance and the pay come by themselves, the tax goes to the treasury; one takes shares, another lowers the pay for unpaid days', async () => {
    const [ann, bob] = await Promise.all([w.addInvestor('ann', {}), w.addInvestor('bob', {})]);
    const t0 = bal(w.treasury!);
    const [ia, ib] = await Promise.all([hire(ann, e, {}, 2_000), hire(bob, e)]);
    const [pa, pb] = await Promise.all([claim(ann, ia), claim(bob, ib)]);
    expect([pa.pay.shares!.units, pa.pay.salary, pa.pay.advance]).toEqual([60, 1_440_000, 960_000]);
    await Promise.all([pa.secured, pb.secured]);
    expect(bal(ann.party!) + bal(ann.party!, A)).toBe(0);                    // locked, not paid yet
    await expect(claim(ann, ia)).rejects.toThrow('already locked');          // one period — one deal
    await takeUnpaid(bob, ib, 0, 3);
    await Promise.all([pa.done, pb.done]);
    await balanceIs(ann.party!, 60, A);
    await balanceIs(ann.party!, net(1_440_000) + net(960_000));
    await balanceIs(bob.party!, net(1_800_000 - 300_000) + net(1_200_000));
    await balanceIs(w.treasury!, t0 + 144_000 + 96_000 + 150_000 + 120_000);
  });

  test('the agent comes for every period itself; paid leave is counted; the employer ends the work — the last pay has the severance and the unused leave, and there is nothing after it', async () => {
    const cat = await w.addInvestor('cat', {}), id = await hire(cat, e, { period_ms: 40_000, advance_bp: 0 });
    const pays: PeriodPay[] = [], problems: string[] = [];
    let wake = () => {};
    const count = (n: number) => new Promise<void>(r => { wake = () => { if (pays.length >= n) r(); }; wake(); });
    watchPay(cat, id, { arbiters: w.arbiters, onPay: (_k, p) => { pays.push(p); wake(); }, onProblem: p => { problems.push(p.reason); } });
    await count(1); await pays[0]!.secured;
    expect(await takeLeave(cat, id, 1)).toBe(1);
    await expect(takeLeave(cat, id, 5)).rejects.toThrow('days of paid leave left: 1');
    expect(e.payroll.giveNotice(id).period).toBe(1);
    await count(2); await pays[1]!.secured;
    expect(job(cat, id)!.ending).toMatchObject({ by: 'employer', period: 1 });
    expect([pays[1]!.pay.leave_paid, pays[1]!.pay.severance]).toEqual([3 * 100_000, 2 * SALARY]);
    await Promise.all(pays.map(p => p.done));
    await balanceIs(cat.party!, net(SALARY) + net(3 * SALARY + 300_000));
    await expect(claim(cat, id, 2)).rejects.toThrow('ended');
    expect(problems).toEqual([]);
    stopPay(cat, id);
  });

  test('the employer cannot pay — the person learns it at the start of the period; nobody else can take the contract; a person leaves: no severance', async () => {
    const dan = await w.addInvestor('dan', {}), id = await hire(dan, poor);
    const reason = await new Promise<string>(r => watchPay(dan, id, { arbiters: w.arbiters, onProblem: p => r(p.reason) }));
    expect(reason).toContain('cannot lock the pay');
    stopPay(dan, id);
    const eve = await w.addInvestor('eve', {});
    await expect(quoteJob(eve, { did: poor.payroll.did, url: poor.url })).rejects.toThrow('no job offer');
    await expect(eve.deals.requestQuote(poor.payroll.did, poor.url, { contract: id, period: 0 })).rejects.toThrow('not your contract');
    expect(await giveNotice(dan, id)).toMatchObject({ by: 'employee', period: 1 });
  });

  test('a dispute before the payday stops the pay; the drawn arbiter rules — the worker is paid, the employer pays the arbiter', async () => {
    const fay = await w.addInvestor('fay', { money: 10_000 }), id = await hire(fay, e, { period_ms: 60_000 });
    const p = await claim(fay, id);
    await p.secured;
    await disputePay(fay, p.id, 'the employer says I was absent, here are the shift records');
    const arb = w.arbiter.a, a0 = bal(arb.node.party!);
    expect((await arb.rule(p.id, { amounts: { salary: p.pay.salary, advance: p.pay.advance }, forfeit: ['employer'], reason: 'the shifts are confirmed' })).ok).toBe(true);
    await p.done;
    await balanceIs(fay.party!, 10_000 + net(p.pay.salary) + net(p.pay.advance));
    await balanceIs(arb.node.party!, a0 + 1_000);
  });
});
