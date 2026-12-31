// End-to-end "secured loan" scenarios (credit/v0, ADR 0101): a licensed bank, a borrower with their own agent. The collateral,
// the release of the loan, the installments and the return or forfeiture of the collateral are decided by the network under the deal plan; the agent pays installments itself by a one-shot trigger.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(240_000);
import { startWorld, CUR, type World } from '../src/world.ts';
import { Lender } from '../../accord-node/examples/lender/lender-service.ts';
import { quoteCredit, takeCredit, stopCredits } from '../../accord-agent/examples/credit/credit.ts';

let w: World, lender: Lender, bank: { did: string; url: string };
beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/credit/', import.meta.url).pathname });
  const org = await w.org('Bank', { legal_name: 'Example Bank', organization: true, lender_license: true }, n => {
    lender = new Lender(n, { chains: [w.chain.did], currency: CUR, min: 10_000, max: 1_000_000, rate_bp: 1000, collateral_pct: 120, period_ms: 25_000, grace_ms: 5_000, fund_ms: 20_000, max_installments: 36 });
    return { behavior: lender.behavior() };
  });
  bank = { did: org.node.did, url: org.url };
  w.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);              // whom the borrower trusts: the bank's passport is checked through it
  await w.mint(org.node.payTo(), 1_000_000); await org.node.party!.wallet.waitBalance(CUR, 1_000_000);
}, 240_000);
afterAll(() => { stopCredits(w.agent); w?.stop(); });

const bal = () => w.agent.party!.wallet.balance(CUR);
const bankBal = () => lender.node.party!.wallet.balance(CUR);

describe('secured loan', () => {
  test('loan released, two installments paid by themselves on time, collateral returned; not above the limit', async () => {
    await expect(quoteCredit(w.agent, bank as never, { amount: { amount: 5_000_000, currency: CUR }, installments: 2 })).rejects.toThrow('amount');
    const c = await quoteCredit(w.agent, bank as never, { amount: { amount: 100_000, currency: CUR }, installments: 2, max_total: 120_000 });
    expect(c.terms.schedule.installments).toEqual([55_000, 55_000]);
    expect(c.terms.collateral.amount).toBe(120_000);
    const b0 = bal(), k0 = bankBal();
    const r = await takeCredit(w.agent, c, { chain: w.chain, margin_ms: 12_000 });
    await w.agent.party!.wallet.waitUntil(() => bal() === b0 - 120_000 + 100_000);      // the collateral left, the loan arrived
    expect(await r.done).toBe('repaid');
    await w.agent.party!.wallet.waitUntil(() => bal() === b0 - 10_000);                 // 110 000 repaid, the collateral is back
    await lender.node.party!.wallet.waitUntil(() => bankBal() === k0 + 10_000);
  });

  test('an installment is not paid by the deadline with grace — the collateral goes to the bank, the network decides by itself', async () => {
    const c = await quoteCredit(w.agent, bank as never, { amount: { amount: 50_000, currency: CUR }, installments: 36 });      // three years in one deal
    const b0 = bal(), k0 = bankBal();
    const r = await takeCredit(w.agent, c, { chain: w.chain, autopay: false });
    expect(await r.done).toBe('collateral_taken');
    await lender.node.party!.wallet.waitUntil(() => bankBal() === k0 - 50_000 + 60_000);
    expect(bal()).toBe(b0 - 60_000 + 50_000);
  });
});
