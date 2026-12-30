// A loan against a deposit (ADR 0101): the network gives the loan, takes the payments by the schedule and returns the deposit, or gives it to the bank.
import { Lender } from '../../../accord-node/examples/lender/lender-service.ts';
import { quoteCredit, stopCredits, takeCredit } from '../../../accord-agent/examples/credit/credit.ts';
import { closed, type StartSphere } from './site.ts';

export const credit: StartSphere = async s => {
  let bank!: Lender;
  // a month takes 40 seconds here
  const m = await s.member({ id: 'lender', role: 'lender', name: 'Lighthouse Credit', from: s.notary, claims: { legal_name: 'Lighthouse Credit', lender_license: true }, where: { profile: { description: 'Loans against a deposit, 5 % for the whole term' } }, cash: { [s.currency]: 50_000_000 },
    serve: n => { bank = new Lender(n, { chains: [s.chain.did], currency: s.currency, min: 1_000_00, max: 100_000_00, rate_bp: 500, collateral_pct: 120, period_ms: 40_000, grace_ms: 10_000, fund_ms: 30_000 }); return { behavior: bank.behavior() }; } });
  const me = await s.person({ id: 'borrower', name: 'Somying Kaew', from: s.notary, area: 'Phuket Town' });
  s.onStop(() => stopCredits(me));

  return { id: 'credit', async story(t) {
    const amount = t.r.int(5, 20) * 1_000_00, forgets = t.r.chance(0.2);
    const c = await quoteCredit(me, { did: m.did, url: m.url }, { amount: { amount, currency: s.currency }, installments: 2 }), loan = await takeCredit(me, c, { chain: s.chain, autopay: !forgets, margin_ms: 15_000 });
    t.log(`credit: ฿${amount / 100} for 2 months`);
    t.log(`credit: ${await loan.done === 'repaid' ? 'repaid, the deposit is back' : 'not repaid, the deposit went to the bank'}`);
    await closed(me.party!, loan.id);
  } };
};
